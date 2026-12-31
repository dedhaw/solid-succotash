//! Which worktrees make up each workspace.
//!
//! A workspace is a group of the user's worktrees ([`super::shown`]) of one
//! repository, shown by clients as one unit of work. Every shown worktree is
//! in exactly one group. The main worktree is always alone in the main
//! workspace (`main:<repo id>`), which is never stored, except for its name.
//! The other groups (`ws_<unique>`) are kept in
//! `data_dir/worktrees/workspaces.json`.
//!
//! A member is recorded with what identified its worktree when it joined, as
//! in `shown.json`: a worktree removed and made again at the same path by
//! something else joins nothing by inheritance. A worktree that is removed or
//! hidden leaves its group, and a group left empty is deleted. A shown
//! worktree that is in no group (shown before there were groups, or by an
//! older daemon) gets a group of its own the next time it is listed.

use std::collections::BTreeMap;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::Mutex;

use serde::{Deserialize, Serialize};
use workspace_protocol::worktrees::WorkspaceGroup;

use crate::{Error, Result};

/// The id of a repository's main workspace.
pub(super) fn main_id(repo: &str) -> String {
    format!("main:{repo}")
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
struct Member {
    /// The worktree's path, as git lists it.
    path: String,
    /// What [`super::identity`] said of it when it joined.
    #[serde(default)]
    id: Option<String>,
    /// The store's count ([`Store::moment`]) when it joined; 0 once read from
    /// disk. A listing from before that says nothing about it.
    #[serde(skip)]
    joined: u64,
}

impl Member {
    /// As `Shown::is`: with either identity unknown, the path decides.
    fn is(&self, path: &str, id: Option<&str>) -> bool {
        self.path == path
            && match (self.id.as_deref(), id) {
                (Some(then), Some(now)) => then == now,
                _ => true,
            }
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
struct Group {
    id: String,
    /// Id of the repository.
    repo: String,
    #[serde(default)]
    name: Option<String>,
    members: Vec<Member>,
    created_ms: u64,
    /// The agents (`<kind>:<id>`) at home in the main worktree whose
    /// worktrees go into this group: the group their first one started.
    #[serde(default)]
    agents: Vec<String>,
}

impl Group {
    fn wire(&self) -> WorkspaceGroup {
        WorkspaceGroup {
            id: self.id.clone(),
            name: self.name.clone(),
            worktrees: self
                .members
                .iter()
                .map(|member| member.path.clone())
                .collect(),
            created_ms: self.created_ms,
        }
    }

    fn holds(&self, path: &str, id: Option<&str>) -> bool {
        self.members.iter().any(|member| member.is(path, id))
    }
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
struct File {
    #[serde(default)]
    groups: Vec<Group>,
    /// Names of main workspaces, by repository id.
    #[serde(default)]
    main_names: BTreeMap<String, String>,
}

impl File {
    /// Takes the worktree at `path` out of whatever group holds it, and
    /// deletes a group that is left empty.
    fn take_out(&mut self, path: &str) {
        for group in &mut self.groups {
            group.members.retain(|member| member.path != path);
        }
        self.groups.retain(|group| !group.members.is_empty());
    }

    fn new_group(&mut self, repo: &str, member: Member, agent: Option<&str>) -> Group {
        self.take_out(&member.path);
        let group = Group {
            id: format!("ws_{}", uuid::Uuid::new_v4().simple()),
            repo: repo.to_string(),
            name: None,
            members: vec![member],
            created_ms: now_ms(),
            agents: agent.map(str::to_string).into_iter().collect(),
        };
        self.groups.push(group.clone());
        group
    }

    /// Puts the worktree into the group `into` (which must be there) at the
    /// end. Returns whether that changed anything.
    fn put(&mut self, into: &str, member: Member) -> bool {
        let already = self
            .groups
            .iter()
            .any(|group| group.id == into && group.holds(&member.path, member.id.as_deref()));
        if already {
            return false;
        }
        self.take_out(&member.path);
        if let Some(group) = self.groups.iter_mut().find(|group| group.id == into) {
            group.members.push(member);
        }
        true
    }

    /// The group holding the worktree, if it is alone there.
    fn alone_in(&self, path: &str, id: Option<&str>) -> Option<&Group> {
        self.groups
            .iter()
            .find(|group| group.holds(path, id))
            .filter(|group| group.members.len() == 1)
    }
}

/// A linked worktree as a listing found it.
pub(super) struct Listed<'a> {
    pub path: &'a str,
    pub id: Option<&'a str>,
    pub shown: bool,
}

/// A repository's workspaces as clients get them.
pub(super) struct Assigned {
    /// The main workspace first, then the others by `created_ms`.
    pub workspaces: Vec<WorkspaceGroup>,
    /// Something was stored or forgotten to get there.
    pub changed: bool,
}

pub(super) struct Store {
    file: PathBuf,
    state: Mutex<File>,
    /// Goes up with every worktree that joins a group.
    joins: AtomicU64,
}

impl Store {
    /// A missing file means no groups yet; so does one that cannot be read,
    /// which is reported in the log. Shown worktrees then get groups of their
    /// own as they are listed.
    pub fn load(file: PathBuf) -> Self {
        let state = match std::fs::read(&file) {
            Ok(bytes) => serde_json::from_slice(&bytes).unwrap_or_else(|error| {
                tracing::warn!(path = %file.display(), %error, "ignoring an unreadable list of workspaces");
                File::default()
            }),
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => File::default(),
            Err(error) => {
                tracing::warn!(path = %file.display(), %error, "cannot read the list of workspaces");
                File::default()
            }
        };
        Self {
            file,
            state: Mutex::new(state),
            joins: AtomicU64::new(0),
        }
    }

    /// Where the store is now. Taken before git is asked for a listing, it
    /// tells [`Store::assign`] which worktrees joined while git and the
    /// checks after it ran.
    pub fn moment(&self) -> u64 {
        self.joins.load(Ordering::SeqCst)
    }

    /// A member that joins now. Called with the state locked.
    fn member(&self, path: &str, id: Option<String>) -> Member {
        Member {
            path: path.to_string(),
            id,
            joined: self.joins.fetch_add(1, Ordering::SeqCst) + 1,
        }
    }

    /// Brings the groups of `repo` in line with a listing of its linked
    /// worktrees (`listed`, the main one left out), and returns them.
    ///
    /// A member that is not listed and shown any more leaves its group; a
    /// shown worktree in no group gets one of its own. `asof` is the
    /// [`Store::moment`] from before the listing began: a worktree that
    /// joined since may be missing from it, or be another one than it says,
    /// so it stays as it is.
    pub fn assign(
        &self,
        repo: &str,
        main_path: &str,
        listed: &[Listed<'_>],
        asof: u64,
    ) -> Assigned {
        let mut state = self.lock();
        let before = state.clone();
        for group in state.groups.iter_mut().filter(|group| group.repo == repo) {
            group.members.retain(|member| {
                member.joined > asof
                    || listed
                        .iter()
                        .any(|worktree| worktree.shown && member.is(worktree.path, worktree.id))
            });
        }
        state.groups.retain(|group| !group.members.is_empty());
        for worktree in listed.iter().filter(|worktree| worktree.shown) {
            let grouped = state.groups.iter().any(|group| {
                group.repo == repo
                    && group.members.iter().any(|member| {
                        member.is(worktree.path, worktree.id)
                            || (member.path == worktree.path && member.joined > asof)
                    })
            });
            if !grouped {
                let member = self.member(worktree.path, worktree.id.map(str::to_string));
                state.new_group(repo, member, None);
            }
        }
        let changed = *state != before;
        if changed {
            self.save(&state);
        }
        Assigned {
            workspaces: wire(&state, repo, main_path),
            changed,
        }
    }

    /// Fails unless `id` is a workspace of `repo` that other worktrees can
    /// join: not the main one.
    pub fn joinable(&self, repo: &str, id: &str) -> Result<()> {
        if id.starts_with("main:") {
            return Err(main_takes_no_other());
        }
        let state = self.lock();
        match state.groups.iter().find(|group| group.id == id) {
            Some(group) if group.repo == repo => Ok(()),
            Some(_) => Err(Error::Invalid(format!(
                "workspace {id} belongs to another repository"
            ))),
            None => Err(unknown_workspace(id)),
        }
    }

    /// Puts the linked worktree at `path` into the workspace `into`, or with
    /// `None` into a new workspace of its own (one that is already alone in
    /// its workspace stays there). Returns the workspace it is in now, and
    /// whether that changed anything.
    pub fn put(
        &self,
        repo: &str,
        path: &str,
        id: Option<String>,
        into: Option<&str>,
    ) -> Result<(WorkspaceGroup, bool)> {
        if let Some(into) = into {
            self.joinable(repo, into)?;
        }
        let mut state = self.lock();
        let member = self.member(path, id);
        let (group, changed) = match into {
            Some(into) => {
                let changed = state.put(into, member);
                let group = state.groups.iter().find(|group| group.id == into).cloned();
                (group.ok_or_else(|| unknown_workspace(into))?, changed)
            }
            None => match state.alone_in(path, member.id.as_deref()).cloned() {
                Some(group) => (group, false),
                None => (state.new_group(repo, member, None), true),
            },
        };
        if changed {
            self.save(&state);
        }
        Ok((group.wire(), changed))
    }

    /// Puts a worktree the agent `agent` made into its workspace: the one
    /// `home` (the workspace of the agent's home) names, when there is one
    /// other than main. For an agent at home in the main worktree, the
    /// workspace its first worktree started, made now if there is none.
    pub fn put_for_agent(
        &self,
        repo: &str,
        path: &str,
        id: Option<String>,
        home: Option<&str>,
        agent: &str,
    ) -> (WorkspaceGroup, bool) {
        let mut state = self.lock();
        let member = self.member(path, id);
        let home = home
            .filter(|home| !home.starts_with("main:"))
            .filter(|home| {
                state
                    .groups
                    .iter()
                    .any(|group| group.id == *home && group.repo == repo)
            })
            .map(str::to_string);
        let into = home.or_else(|| {
            state
                .groups
                .iter()
                .find(|group| group.repo == repo && group.agents.iter().any(|a| a == agent))
                .map(|group| group.id.clone())
        });
        let (group, changed) = match into {
            Some(into) => {
                let changed = state.put(&into, member);
                let group = state.groups.iter().find(|group| group.id == into).cloned();
                (group.expect("the group is there"), changed)
            }
            None => {
                // Alone in a group already (it was listed in between): that
                // group is the agent's.
                let alone = state
                    .alone_in(path, member.id.as_deref())
                    .map(|group| group.id.clone());
                match alone {
                    Some(alone) => {
                        let group = state
                            .groups
                            .iter_mut()
                            .find(|group| group.id == alone)
                            .expect("the group is there");
                        group.agents.push(agent.to_string());
                        (group.clone(), true)
                    }
                    None => (state.new_group(repo, member, Some(agent)), true),
                }
            }
        };
        if changed {
            self.save(&state);
        }
        (group.wire(), changed)
    }

    /// The id of the workspace holding the linked worktree at `path`.
    pub fn group_of(&self, repo: &str, path: &str, id: Option<&str>) -> Option<String> {
        self.lock()
            .groups
            .iter()
            .find(|group| group.repo == repo && group.holds(path, id))
            .map(|group| group.id.clone())
    }

    /// Names the workspace `id` of `repo`, or with `None` (or blanks) takes
    /// its name away. Returns the repository's workspaces' new state of it.
    pub fn rename(
        &self,
        repo: &str,
        main_path: &str,
        id: &str,
        name: Option<&str>,
    ) -> Result<(WorkspaceGroup, bool)> {
        let name = name
            .map(|name| name.trim().to_string())
            .filter(|name| !name.is_empty());
        let mut state = self.lock();
        let before = state.clone();
        if id == main_id(repo) {
            match &name {
                Some(name) => state.main_names.insert(repo.to_string(), name.clone()),
                None => state.main_names.remove(repo),
            };
        } else {
            let group = state
                .groups
                .iter_mut()
                .find(|group| group.id == id && group.repo == repo)
                .ok_or_else(|| unknown_workspace(id))?;
            group.name = name;
        }
        let changed = *state != before;
        if changed {
            self.save(&state);
        }
        let group = wire(&state, repo, main_path)
            .into_iter()
            .find(|group| group.id == id)
            .ok_or_else(|| unknown_workspace(id))?;
        Ok((group, changed))
    }

    /// The repository a workspace id belongs to, if it is a stored one.
    pub fn repo_of(&self, id: &str) -> Option<String> {
        if let Some(repo) = id.strip_prefix("main:") {
            return Some(repo.to_string());
        }
        self.lock()
            .groups
            .iter()
            .find(|group| group.id == id)
            .map(|group| group.repo.clone())
    }

    /// The worktree at `path` was removed or hidden: it leaves its group.
    /// Returns whether it was in one.
    pub fn leave(&self, path: &str) -> bool {
        let mut state = self.lock();
        let before = state.clone();
        state.take_out(path);
        let changed = *state != before;
        if changed {
            self.save(&state);
        }
        changed
    }

    /// Forgets the members of `repo` that are not among `listed` (path and
    /// identity) any more.
    pub fn keep_only(&self, repo: &str, listed: &[(&str, Option<&str>)]) {
        let mut state = self.lock();
        let before = state.clone();
        for group in state.groups.iter_mut().filter(|group| group.repo == repo) {
            group
                .members
                .retain(|member| listed.iter().any(|(path, id)| member.is(path, *id)));
        }
        state.groups.retain(|group| !group.members.is_empty());
        if *state != before {
            self.save(&state);
        }
    }

    /// The repository is no longer registered: its workspaces go.
    pub fn forget_repo(&self, repo: &str) {
        let mut state = self.lock();
        let before = state.clone();
        state.groups.retain(|group| group.repo != repo);
        state.main_names.remove(repo);
        if *state != before {
            self.save(&state);
        }
    }

    fn lock(&self) -> std::sync::MutexGuard<'_, File> {
        self.state
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
    }

    fn save(&self, state: &File) {
        if let Err(error) = write(&self.file, state) {
            tracing::warn!(path = %self.file.display(), %error, "could not save the list of workspaces");
        }
    }
}

/// The workspaces of `repo`, main first, then by `created_ms`.
fn wire(state: &File, repo: &str, main_path: &str) -> Vec<WorkspaceGroup> {
    let mut others: Vec<&Group> = state
        .groups
        .iter()
        .filter(|group| group.repo == repo)
        .collect();
    // Stable: groups made in the same millisecond keep the order they were
    // made in.
    others.sort_by_key(|group| group.created_ms);
    let main = WorkspaceGroup {
        id: main_id(repo),
        name: state.main_names.get(repo).cloned(),
        worktrees: vec![main_path.to_string()],
        created_ms: 0,
    };
    std::iter::once(main)
        .chain(others.into_iter().map(Group::wire))
        .collect()
}

fn unknown_workspace(id: &str) -> Error {
    Error::NotFound(format!("no workspace with id {id}"))
}

fn main_takes_no_other() -> Error {
    Error::Invalid("the main workspace holds only the main worktree".into())
}

fn now_ms() -> u64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map_or(0, |since| since.as_millis() as u64)
}

fn write(file: &Path, state: &File) -> std::io::Result<()> {
    if let Some(dir) = file.parent() {
        std::fs::create_dir_all(dir)?;
    }
    let temporary = file.with_extension("json.tmp");
    std::fs::write(&temporary, serde_json::to_vec_pretty(state)?)?;
    std::fs::rename(&temporary, file)
}

#[cfg(test)]
mod tests {
    use super::*;

    /// A listing nothing joined during.
    const NOW: u64 = u64::MAX;

    fn listed<'a>(paths: &[&'a str]) -> Vec<Listed<'a>> {
        paths
            .iter()
            .map(|path| Listed {
                path,
                id: None,
                shown: true,
            })
            .collect()
    }

    fn store() -> (tempfile::TempDir, Store) {
        let tmp = tempfile::tempdir().unwrap();
        let store = Store::load(tmp.path().join("workspaces.json"));
        (tmp, store)
    }

    #[test]
    fn every_shown_worktree_gets_a_workspace_of_its_own_and_main_comes_first() {
        let (tmp, store) = store();
        let mut worktrees = listed(&["/r-a", "/r-b"]);
        worktrees.push(Listed {
            path: "/r-hidden",
            id: None,
            shown: false,
        });
        let assigned = store.assign("r1", "/r", &worktrees, NOW);
        assert!(assigned.changed);
        let ids: Vec<_> = assigned
            .workspaces
            .iter()
            .map(|group| group.worktrees.clone())
            .collect();
        assert_eq!(
            ids,
            vec![
                vec!["/r".to_string()],
                vec!["/r-a".to_string()],
                vec!["/r-b".to_string()]
            ]
        );
        assert_eq!(assigned.workspaces[0].id, "main:r1");
        assert!(assigned.workspaces[1].id.starts_with("ws_"));

        // Nothing new the second time, and the same after a restart.
        let again = store.assign("r1", "/r", &worktrees, NOW);
        assert!(!again.changed);
        assert_eq!(again.workspaces, assigned.workspaces);
        let reloaded = Store::load(tmp.path().join("workspaces.json"));
        assert_eq!(
            reloaded.assign("r1", "/r", &worktrees, NOW).workspaces,
            assigned.workspaces
        );
    }

    #[test]
    fn a_worktree_that_leaves_takes_an_empty_workspace_with_it() {
        let (_tmp, store) = store();
        let assigned = store.assign("r1", "/r", &listed(&["/r-a", "/r-b"]), NOW);
        let a = assigned.workspaces[1].id.clone();
        store.put("r1", "/r-b", None, Some(&a)).unwrap();
        let groups = store
            .assign("r1", "/r", &listed(&["/r-a", "/r-b"]), NOW)
            .workspaces;
        assert_eq!(groups.len(), 2);
        assert_eq!(groups[1].worktrees, ["/r-a", "/r-b"]);

        assert!(store.leave("/r-a"));
        let groups = store.assign("r1", "/r", &listed(&["/r-b"]), NOW).workspaces;
        assert_eq!(groups[1].worktrees, ["/r-b"]);
        assert_eq!(groups[1].id, a);

        // Gone from the listing: it leaves, and the empty group goes.
        let groups = store.assign("r1", "/r", &[], NOW).workspaces;
        assert_eq!(groups.len(), 1);
        assert!(matches!(
            store.put("r1", "/r-c", None, Some(&a)),
            Err(Error::NotFound(_))
        ));
    }

    #[test]
    fn a_listing_from_before_a_worktree_joined_does_not_take_it_out() {
        let (_tmp, store) = store();
        let assigned = store.assign("r1", "/r", &listed(&["/r-a"]), NOW);
        let a = assigned.workspaces[1].id.clone();

        // A client asks for the list, and while git runs /r-b is made in /r-a's.
        let before = store.moment();
        store.put("r1", "/r-b", Some("2".into()), Some(&a)).unwrap();
        let late = store.assign("r1", "/r", &listed(&["/r-a"]), before);
        assert_eq!(late.workspaces[1].worktrees, ["/r-a", "/r-b"]);
        assert!(!late.changed);

        // Nor does one that still lists what was at its path before.
        let old = [Listed {
            path: "/r-b",
            id: Some("1"),
            shown: true,
        }];
        let mut worktrees = listed(&["/r-a"]);
        worktrees.extend(old);
        let late = store.assign("r1", "/r", &worktrees, before);
        assert_eq!(late.workspaces.len(), 2);

        // A listing that began after it joined is believed.
        let groups = store
            .assign("r1", "/r", &listed(&["/r-a"]), store.moment())
            .workspaces;
        assert_eq!(groups[1].worktrees, ["/r-a"]);
    }

    #[test]
    fn another_worktree_later_at_the_same_path_joins_nothing() {
        let (_tmp, store) = store();
        let first = [Listed {
            path: "/r-a",
            id: Some("1"),
            shown: true,
        }];
        let a = store.assign("r1", "/r", &first, NOW).workspaces[1].clone();
        store.rename("r1", "/r", &a.id, Some("Auth")).unwrap();
        let second = [Listed {
            path: "/r-a",
            id: Some("2"),
            shown: true,
        }];
        let groups = store.assign("r1", "/r", &second, NOW).workspaces;
        assert_eq!(groups.len(), 2);
        assert_ne!(groups[1].id, a.id);
        assert_eq!(groups[1].name, None);
    }

    #[test]
    fn nothing_joins_main_or_a_workspace_of_another_repository() {
        let (_tmp, store) = store();
        let other = store.assign("r2", "/q", &listed(&["/q-a"]), NOW).workspaces[1]
            .id
            .clone();
        store.assign("r1", "/r", &listed(&["/r-a"]), NOW);
        assert!(matches!(
            store.put("r1", "/r-a", None, Some("main:r1")),
            Err(Error::Invalid(_))
        ));
        assert!(matches!(
            store.put("r1", "/r-a", None, Some(&other)),
            Err(Error::Invalid(_))
        ));
    }

    #[test]
    fn splitting_out_makes_a_new_workspace_unless_it_is_alone_already() {
        let (_tmp, store) = store();
        let groups = store
            .assign("r1", "/r", &listed(&["/r-a", "/r-b"]), NOW)
            .workspaces;
        let (a, b) = (groups[1].id.clone(), groups[2].id.clone());
        let (alone, changed) = store.put("r1", "/r-a", None, None).unwrap();
        assert_eq!((alone.id.as_str(), changed), (a.as_str(), false));

        store.put("r1", "/r-b", None, Some(&a)).unwrap();
        let (split, changed) = store.put("r1", "/r-b", None, None).unwrap();
        assert!(changed);
        assert_ne!(split.id, a);
        assert_ne!(split.id, b);
        assert_eq!(split.worktrees, ["/r-b"]);
    }

    #[test]
    fn an_agent_at_home_in_main_keeps_its_worktrees_together() {
        let (_tmp, store) = store();
        let (first, _) = store.put_for_agent("r1", "/r-a", None, Some("main:r1"), "chat:c1");
        let (second, _) = store.put_for_agent("r1", "/r-b", None, None, "chat:c1");
        assert_eq!(first.id, second.id);
        assert_eq!(second.worktrees, ["/r-a", "/r-b"]);
        let (other, _) = store.put_for_agent("r1", "/r-c", None, None, "chat:c2");
        assert_ne!(other.id, first.id);

        // An agent at home in a workspace adds to that one.
        let (joined, _) = store.put_for_agent("r1", "/r-d", None, Some(&other.id), "terminal:t1");
        assert_eq!(joined.id, other.id);
        assert_eq!(joined.worktrees, ["/r-c", "/r-d"]);
    }

    #[test]
    fn the_main_workspace_can_be_named_and_named_back() {
        let (_tmp, store) = store();
        let (main, changed) = store.rename("r1", "/r", "main:r1", Some(" Home ")).unwrap();
        assert_eq!((main.name.as_deref(), changed), (Some("Home"), true));
        let (main, _) = store.rename("r1", "/r", "main:r1", Some("  ")).unwrap();
        assert_eq!(main.name, None);
        assert!(matches!(
            store.rename("r1", "/r", "ws_nope", None),
            Err(Error::NotFound(_))
        ));
    }
}
