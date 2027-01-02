//! `/api/worktrees`: registered repositories and their git worktrees.
//!
//! | Method | Path | |
//! |---|---|---|
//! | `GET` | `/repos` | registered repositories |
//! | `POST` | `/repos` | register one (`AddRepo`) |
//! | `DELETE` | `/repos/{id}` | forget one; nothing on disk changes |
//! | `GET` | `/open` | the repositories open in the app on a computer (`OpenRepos`); what a phone lists |
//! | `PATCH` | `/open` | that app opened or closed some (`ChangeOpenRepos`); answers the `OpenRepos` |
//! | `GET` | `/repos/{id}/setup` | what its new worktrees get (`RepoSetup`) |
//! | `PATCH` | `/repos/{id}/setup` | change that (`ChangeRepoSetup`); answers the `RepoSetup` |
//! | `POST` | `/setup/run` | run the setup command in a worktree, again or (with `approve`) for the first time (`RunSetup`); answers the `WorktreeSetup` |
//! | `POST` | `/setup/dismiss` | stop saying how its setup stands (`DismissSetup`) |
//! | `GET` | `/` | worktrees of every repository, or of `?repo=<id>`; with `&dirty=false` without looking for uncommitted changes, which is much quicker |
//! | `POST` | `/` | create a worktree (`CreateWorktree`) |
//! | `DELETE` | `/` | remove a worktree (`RemoveWorktree` as the query) |
//! | `GET` | `/pulls` | the pull request of each worktree's branch, for every repository or `?repo=<id>`; `&fresh=true` asks GitHub again |
//! | `GET` | `/pulls/failures?path=<worktree>` | the failed checks of its pull request, with the end of their logs (`PullFailures`) |
//! | `GET` | `/pulls/comments?path=<worktree>` | the open comments on it (`PullComments`) |
//! | `POST` | `/show` | make a worktree one of the user's workspaces (`ShowWorktree`) |
//! | `POST` | `/hide` | stop showing it as a workspace (`ShowWorktree`) |
//!
//! [`workspaces`] is mounted at `/api/workspaces`: the groups of worktrees
//! clients show as one workspace each (`RepoWorktrees::workspaces`).
//!
//! | Method | Path | |
//! |---|---|---|
//! | `POST` | `/move` | move a shown linked worktree into another workspace, or with `workspace: null` into one of its own (`MoveWorktree`); answers the `WorkspaceGroup` it is in now |
//! | `PATCH` | `/{id}` | name a workspace, or with `name: null` go back to its branch (`RenameWorkspace`); answers the `WorkspaceGroup` |
//!
//! Moving the main worktree, or anything into the main workspace, is
//! `400 invalid`; an unknown workspace is `404 not_found`.
//!
//! Anything git refuses comes back as `400 invalid` with git's explanation.
//! `/pulls` does not fail when pull requests cannot be looked up: that
//! repository's `unavailable` says why. `/pulls/failures` and
//! `/pulls/comments` are `404 not_found` without a pull request, and
//! `502 unavailable` with the reason when GitHub could not be asked.

use axum::{
    extract::{
        rejection::{JsonRejection, QueryRejection},
        Path, Query, State,
    },
    http::StatusCode,
    routing::{delete, get, patch, post},
    Json, Router,
};
use serde::Deserialize;
use workspace_core::worktrees::Changes;
use workspace_protocol::worktrees::{
    AddRepo, ChangeOpenRepos, ChangeRepoSetup, CreateWorktree, DismissSetup, MoveWorktree,
    OpenRepos, PullComments, PullFailures, RemoveWorktree, RenameWorkspace, Repo, RepoPulls,
    RepoSetup, RepoWorktrees, RunSetup, ShowWorktree, WorkspaceGroup, Worktree, WorktreeSetup,
};

use crate::{error::ApiFailure, ApiResult, AppState};

pub fn router() -> Router<AppState> {
    Router::new()
        .route("/", get(list).post(create).delete(remove))
        .route("/pulls", get(pulls))
        .route("/pulls/failures", get(pull_failures))
        .route("/pulls/comments", get(pull_comments))
        .route("/show", post(show))
        .route("/hide", post(hide))
        .route("/repos", get(repos).post(add_repo))
        .route("/open", get(open_repos).patch(change_open_repos))
        .route("/repos/{id}", delete(remove_repo))
        .route("/setup/run", post(run_setup))
        .route("/setup/dismiss", post(dismiss_setup))
        .route("/repos/{id}/setup", get(repo_setup).patch(change_setup))
}

/// Mounted at `/api/workspaces`.
pub fn workspaces() -> Router<AppState> {
    Router::new()
        .route("/move", post(move_worktree))
        .route("/{id}", patch(rename_workspace))
}

#[derive(Debug, Deserialize)]
struct ListQuery {
    repo: Option<String>,
    /// False: do not look for uncommitted changes; `dirty` is then false on
    /// every worktree.
    dirty: Option<bool>,
}

#[derive(Debug, Deserialize)]
struct PullsQuery {
    repo: Option<String>,
    /// Ask `gh` again instead of reusing its last answer.
    #[serde(default)]
    fresh: bool,
}

/// A body or query that does not parse is the caller's mistake, reported in
/// the same JSON shape as every other error.
fn body<T>(parsed: Result<Json<T>, JsonRejection>) -> ApiResult<T> {
    parsed
        .map(|Json(value)| value)
        .map_err(|rejection| ApiFailure::invalid(rejection.body_text()))
}

fn query<T>(parsed: Result<Query<T>, QueryRejection>) -> ApiResult<T> {
    parsed
        .map(|Query(value)| value)
        .map_err(|rejection| ApiFailure::invalid(rejection.body_text()))
}

async fn repos(State(core): State<AppState>) -> Json<Vec<Repo>> {
    Json(core.worktrees.repos())
}

async fn add_repo(
    State(core): State<AppState>,
    request: Result<Json<AddRepo>, JsonRejection>,
) -> ApiResult<Json<Repo>> {
    let request = body(request)?;
    Ok(Json(core.worktrees.add_repo(&request.path).await?))
}

async fn remove_repo(
    State(core): State<AppState>,
    Path(id): Path<String>,
) -> ApiResult<StatusCode> {
    core.worktrees.remove_repo(&id)?;
    Ok(StatusCode::NO_CONTENT)
}

async fn open_repos(State(core): State<AppState>) -> Json<OpenRepos> {
    Json(OpenRepos {
        paths: core.worktrees.open_repos(),
    })
}

async fn change_open_repos(
    State(core): State<AppState>,
    request: Result<Json<ChangeOpenRepos>, JsonRejection>,
) -> ApiResult<Json<OpenRepos>> {
    Ok(Json(OpenRepos {
        paths: core.worktrees.change_open_repos(&body(request)?),
    }))
}

async fn repo_setup(
    State(core): State<AppState>,
    Path(id): Path<String>,
) -> ApiResult<Json<RepoSetup>> {
    Ok(Json(core.worktrees.repo_setup(&id).await?))
}

async fn change_setup(
    State(core): State<AppState>,
    Path(id): Path<String>,
    request: Result<Json<ChangeRepoSetup>, JsonRejection>,
) -> ApiResult<Json<RepoSetup>> {
    Ok(Json(
        core.worktrees.change_setup(&id, body(request)?).await?,
    ))
}

async fn run_setup(
    State(core): State<AppState>,
    request: Result<Json<RunSetup>, JsonRejection>,
) -> ApiResult<Json<WorktreeSetup>> {
    Ok(Json(core.worktrees.run_setup(body(request)?).await?))
}

async fn dismiss_setup(
    State(core): State<AppState>,
    request: Result<Json<DismissSetup>, JsonRejection>,
) -> ApiResult<StatusCode> {
    core.worktrees.dismiss_setup(&body(request)?.path).await?;
    Ok(StatusCode::NO_CONTENT)
}

async fn list(
    State(core): State<AppState>,
    request: Result<Query<ListQuery>, QueryRejection>,
) -> ApiResult<Json<Vec<RepoWorktrees>>> {
    let request = query(request)?;
    let changes = match request.dirty {
        Some(false) => Changes::Skip,
        _ => Changes::Look,
    };
    Ok(Json(
        core.worktrees
            .list_with(request.repo.as_deref(), changes)
            .await?,
    ))
}

async fn create(
    State(core): State<AppState>,
    request: Result<Json<CreateWorktree>, JsonRejection>,
) -> ApiResult<Json<Worktree>> {
    Ok(Json(core.worktrees.create(body(request)?).await?))
}

async fn remove(
    State(core): State<AppState>,
    request: Result<Query<RemoveWorktree>, QueryRejection>,
) -> ApiResult<StatusCode> {
    core.worktrees.remove(query(request)?).await?;
    Ok(StatusCode::NO_CONTENT)
}

async fn pulls(
    State(core): State<AppState>,
    request: Result<Query<PullsQuery>, QueryRejection>,
) -> ApiResult<Json<Vec<RepoPulls>>> {
    let request = query(request)?;
    Ok(Json(
        core.worktrees
            .pulls(request.repo.as_deref(), request.fresh)
            .await?,
    ))
}

#[derive(Debug, Deserialize)]
struct PullQuery {
    /// Absolute path of the worktree.
    path: String,
}

/// What GitHub said, or that it could not be asked.
fn read<T>(answer: Result<T, String>) -> ApiResult<Json<T>> {
    answer
        .map(Json)
        .map_err(|reason| ApiFailure::new(StatusCode::BAD_GATEWAY, "unavailable", reason))
}

async fn pull_failures(
    State(core): State<AppState>,
    request: Result<Query<PullQuery>, QueryRejection>,
) -> ApiResult<Json<PullFailures>> {
    read(core.worktrees.pull_failures(&query(request)?.path).await?)
}

async fn pull_comments(
    State(core): State<AppState>,
    request: Result<Query<PullQuery>, QueryRejection>,
) -> ApiResult<Json<PullComments>> {
    read(core.worktrees.pull_comments(&query(request)?.path).await?)
}

async fn show(
    State(core): State<AppState>,
    request: Result<Json<ShowWorktree>, JsonRejection>,
) -> ApiResult<Json<Worktree>> {
    Ok(Json(core.worktrees.show(&body(request)?.path).await?))
}

async fn hide(
    State(core): State<AppState>,
    request: Result<Json<ShowWorktree>, JsonRejection>,
) -> ApiResult<Json<Worktree>> {
    Ok(Json(core.worktrees.hide(&body(request)?.path).await?))
}

async fn move_worktree(
    State(core): State<AppState>,
    request: Result<Json<MoveWorktree>, JsonRejection>,
) -> ApiResult<Json<WorkspaceGroup>> {
    Ok(Json(core.worktrees.move_worktree(body(request)?).await?))
}

async fn rename_workspace(
    State(core): State<AppState>,
    Path(id): Path<String>,
    request: Result<Json<RenameWorkspace>, JsonRejection>,
) -> ApiResult<Json<WorkspaceGroup>> {
    Ok(Json(core.worktrees.rename_workspace(&id, body(request)?)?))
}
