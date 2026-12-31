//! Workflows, from lines recorded from Claude Code 2.1.352 (`tests/*.jsonl`:
//! only the lines about the workflow, with scripts, paths and ids of the
//! recording taken out).

use workspace_protocol::agents::{WorkflowAgent, WorkflowAgentStatus::*};

use super::super::claude::ClaudeCodec;
use super::*;

const DONE: &str = include_str!("tests/workflow_done.jsonl");
const STOPPED: &str = include_str!("tests/workflow_stopped.jsonl");
const FAILED: &str = include_str!("tests/workflow_failed.jsonl");

struct Told {
    bench: Bench,
    id: String,
    codec: ClaudeCodec,
}

impl Told {
    async fn new() -> Self {
        let bench = Bench::new(resuming(SILENT));
        let id = bench.start(Some("go")).await;
        Self {
            bench,
            id,
            codec: ClaudeCodec::new(std::path::Path::new("/repo/wt")),
        }
    }

    /// Reads `lines` up to and with the first that holds `until`; says what
    /// is left of them.
    fn read<'a>(&mut self, lines: &'a str, until: &str) -> &'a str {
        let mut rest = lines;
        while let Some((line, after)) = rest.split_once('\n') {
            rest = after;
            self.bench.tell(&self.id, self.codec.decode(line));
            if line.contains(until) {
                break;
            }
        }
        rest
    }

    fn workflow(&self) -> ChatItemBody {
        let items = self.bench.transcript(&self.id).items;
        let mut found = items
            .into_iter()
            .map(|item| item.body)
            .filter(|body| matches!(body, ChatItemBody::Workflow { .. }));
        let workflow = found.next().expect("a workflow item");
        assert!(found.next().is_none(), "one item for one workflow");
        workflow
    }

    fn agents(&self) -> Vec<WorkflowAgent> {
        match self.workflow() {
            ChatItemBody::Workflow { agents, .. } => agents,
            _ => unreachable!(),
        }
    }

    fn status(&self) -> ToolStatus {
        match self.workflow() {
            ChatItemBody::Workflow { status, .. } => status,
            _ => unreachable!(),
        }
    }
}

fn statuses(agents: &[WorkflowAgent]) -> Vec<workspace_protocol::agents::WorkflowAgentStatus> {
    agents.iter().map(|agent| agent.status).collect()
}

#[tokio::test]
async fn a_workflow_shows_its_phases_and_agents_and_outlives_the_turn() {
    let mut told = Told::new().await;
    let rest = told.read(DONE, "workflow_progress");
    let ChatItemBody::Workflow {
        name,
        description,
        status: ToolStatus::Running,
        started_at_ms: Some(_),
        phases,
        agents,
        agents_omitted: 0,
        error: None,
        ..
    } = told.workflow()
    else {
        panic!("{:?}", told.workflow());
    };
    assert_eq!(
        (name.as_str(), description.as_deref()),
        ("tiny-swarm", Some("two phases"))
    );
    // The second phase is known before anything of it runs.
    let titles: Vec<_> = phases.iter().map(|phase| phase.title.as_str()).collect();
    assert_eq!(titles, ["Read", "Sum"]);
    // The second agent waits for a free place.
    assert_eq!(statuses(&agents), [Running, Waiting]);
    assert_eq!(agents[1].started_at_ms, None);
    // Nothing is made up for what was not reported.
    assert_eq!((agents[0].tokens, agents[0].tool_uses), (None, None));
    let session = told.bench.session(&told.id);
    assert_eq!(session.subagents[0].name, "tiny-swarm");
    assert_eq!(session.subagents[0].status, ToolStatus::Running);

    // The turn ends, the workflow goes on and is still followed.
    let rest = told.read(rest, "\"type\":\"result\"");
    assert_eq!(told.bench.session(&told.id).status, ChatStatus::Done);
    assert_eq!(told.status(), ToolStatus::Running);
    assert_eq!(told.agents()[0].tool_uses, Some(1), "from the short list");
    let rest = told.read(rest, "workflow_progress");
    let agents = told.agents();
    assert_eq!(statuses(&agents), [Done, Running]);
    assert_eq!(agents[1].tool.as_deref(), Some("Read"));
    assert_eq!(
        agents[1].activity.as_deref(),
        Some("b.txt"),
        "in the worktree"
    );
    assert_eq!(agents[1].tokens, Some(16985));

    told.read(rest, "task_notification");
    let ChatItemBody::Workflow {
        status: ToolStatus::Done,
        agents,
        tool_uses: Some(5),
        tokens: Some(55871),
        duration_ms: Some(5257),
        ..
    } = told.workflow()
    else {
        panic!("{:?}", told.workflow());
    };
    assert_eq!(statuses(&agents), [Done, Done, Done]);
    assert_eq!(agents[2].phase, Some(2));
    assert_eq!(agents[2].result.as_deref(), Some("ok"));
    assert_eq!(agents[2].duration_ms, Some(1449));
    assert!(agents.iter().all(|agent| agent.activity.is_none()));
    let session = told.bench.session(&told.id);
    assert_eq!(session.subagents[0].status, ToolStatus::Done);
    let whole = serde_json::to_string(&told.bench.transcript(&told.id)).unwrap();
    assert!(!whole.contains("never"), "no path of the CLI's own files");
}

#[tokio::test]
async fn an_agent_that_failed_is_told_from_one_that_was_stopped() {
    let mut told = Told::new().await;
    told.read(STOPPED, "task_notification");
    assert_eq!(told.status(), ToolStatus::Stopped);
    let agents = told.agents();
    assert_eq!(statuses(&agents), [Failed, Stopped]);
    assert!(agents[0]
        .error
        .as_deref()
        .unwrap()
        .contains("selected model"));
    assert_eq!(agents[1].error, None);
    assert_eq!(agents[1].duration_ms, None, "the CLI gave none");
}

#[tokio::test]
async fn a_workflow_that_failed_says_why() {
    let mut told = Told::new().await;
    told.read(FAILED, "task_notification");
    let ChatItemBody::Workflow {
        status: ToolStatus::Failed,
        error: Some(error),
        ..
    } = told.workflow()
    else {
        panic!("{:?}", told.workflow());
    };
    assert_eq!(
        error,
        "Dynamic workflow \"throws\" failed: Error: script broke"
    );
    assert_eq!(statuses(&told.agents()), [Done]);
}

#[tokio::test]
async fn a_failed_turn_leaves_the_background_alone_and_the_end_of_the_agent_does_not() {
    let mut told = Told::new().await;
    told.read(DONE, "workflow_progress");
    let background = Update::Subagent {
        key: "bg".into(),
        name: "Explore".into(),
        description: None,
        prompt: None,
        parent: None,
        background: true,
    };
    let inside = Update::Tool {
        key: "t1".into(),
        call: call("Bash"),
        parent: Some("bg".into()),
    };
    let updates = [background, inside, subagent("fg"), turn_end(false)];
    told.bench.tell(&told.id, updates);
    let summaries = |told: &Told| -> Vec<ToolStatus> {
        let session = told.bench.session(&told.id);
        session.subagents.iter().map(|one| one.status).collect()
    };
    assert_eq!(
        summaries(&told),
        [ToolStatus::Running, ToolStatus::Running, ToolStatus::Failed]
    );
    assert!(told.bench.transcript(&told.id).items.iter().any(|item| {
        matches!(
            item.body,
            ChatItemBody::Tool {
                status: ToolStatus::Running,
                ..
            }
        )
    }));

    // After a restart nothing of it runs any more.
    told.bench.chat.flush();
    told.bench = told.bench.restarted(Some(resuming(SILENT)));
    assert_eq!(summaries(&told)[..2], [ToolStatus::Stopped; 2]);
    assert_eq!(statuses(&told.agents()), [Stopped, Stopped]);
}

#[tokio::test]
async fn a_long_list_is_cut_and_the_rest_counted() {
    let mut told = Told::new().await;
    told.read(DONE, "async_launched");
    let agents: Vec<_> = (1..=250)
        .map(|index| {
            serde_json::json!({ "type": "workflow_agent", "index": index, "label": "x",
                "state": if index == 3 { "from-the-future" } else { "start" } })
        })
        .collect();
    let line = serde_json::json!({ "type": "system", "subtype": "task_progress",
        "tool_use_id": "toolu_016Rs4nvwkVhwFhmcox22vp8", "workflow_progress": agents });
    for _ in 0..2 {
        told.bench
            .tell(&told.id, told.codec.decode(&line.to_string()));
    }
    let ChatItemBody::Workflow {
        agents,
        agents_omitted,
        ..
    } = told.workflow()
    else {
        unreachable!()
    };
    assert_eq!((agents.len(), agents_omitted), (200, 49));
    assert!(agents.iter().all(|agent| agent.index != 3), "no guess");
}

/// Asks for an agent of the workflow, with the files under `projects`.
async fn ask(
    bench: &Bench,
    id: &str,
    projects: &std::path::Path,
    index: u32,
) -> Result<WorkflowTranscript> {
    let items = bench.transcript(id).items;
    let workflow = |item: &&ChatItem| matches!(item.body, ChatItemBody::Workflow { .. });
    let item = items.iter().find(workflow).unwrap().id.clone();
    bench
        .chat
        .workflow_transcript_in(Some(projects.to_path_buf()), id, &item, index)
        .await
}

#[tokio::test]
async fn an_agents_transcript_is_found_by_what_the_cli_said_also_after_a_restart() {
    let mut told = Told::new().await;
    let projects = told.bench.dir("projects");
    let dir = told.bench.dir("projects/p/wf");
    let lines = DONE.replace("/never/read", dir.to_str().unwrap());
    told.read(&lines, "async_launched");
    told.read(&lines, "\"state\":\"done\"");
    let missing = |answer: WorkflowTranscript| answer.missing;
    let answer = ask(&told.bench, &told.id, &projects, 1).await.unwrap();
    assert_eq!(missing(answer), Some(TranscriptMissing::NoFile));

    let agent = told.agents()[0].id.clone().expect("the CLI's id");
    let said = r#"{"type":"assistant","message":{"content":[{"type":"text","text":"hi"}]}}"#;
    std::fs::write(dir.join(format!("agent-{agent}.jsonl")), said).unwrap();
    let answer = ask(&told.bench, &told.id, &projects, 1).await.unwrap();
    assert_eq!((answer.items.len(), answer.missing), (1, None));

    let unknown = ask(&told.bench, &told.id, &projects, 99).await;
    assert!(matches!(unknown, Err(Error::NotFound(_))));
    let chat = &told.bench.chat;
    let unknown = chat.workflow_transcript(&told.id, "i999", 1).await;
    assert!(matches!(unknown, Err(Error::NotFound(_))));

    told.bench.chat.shutdown();
    let again = told.bench.restarted(Some(resuming(SILENT)));
    let answer = ask(&again, &told.id, &projects, 1).await.unwrap();
    assert_eq!((answer.items.len(), answer.missing), (1, None));
}

#[tokio::test]
async fn without_the_folder_there_is_no_transcript() {
    let mut told = Told::new().await;
    let lines = DONE.replace("transcriptDir", "elsewhere");
    told.read(&lines, "\"state\":\"done\"");
    let projects = told.bench.dir("projects");
    let answer = ask(&told.bench, &told.id, &projects, 1).await.unwrap();
    assert_eq!(answer.missing, Some(TranscriptMissing::NotRecorded));
    assert!(answer.items.is_empty());
}
