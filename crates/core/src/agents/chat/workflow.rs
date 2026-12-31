//! A workflow: a script that runs many agents in phases (Claude Code's
//! `Workflow` tool). What the CLI says of one, and how it changes its item.
//!
//! Recorded from Claude Code 2.1.352, which documents none of it, so every
//! field is read for what it says and may be missing:
//!
//! - The call is answered at once (`tool_use_result.status:
//!   "async_launched"`); the workflow goes on in the background.
//! - `system`/`task_started` with `task_type: "local_workflow"` and
//!   `workflow_name`; `description` is that of the script.
//! - `task_progress` has `usage` for the whole workflow and one of two lists.
//!   `workflow_progress`: every `workflow_phase` (`index`, `title`) and every
//!   `workflow_agent` started or waiting so far (`index`, `label`,
//!   `phaseIndex`, `state`, `startedAt`, ...). `workflow_agent_tool_calls`:
//!   only `index` and `toolCalls` of the agents that made a call.
//! - An agent's `state` is `start` while it waits for a free place (without
//!   `startedAt`) and when it has begun (with it), then `progress`, `done` or
//!   `error`. One cut short with the workflow is an `error` with
//!   `endedWithRun`.
//! - `task_notification` ends it, with the last `workflow_progress`. Its
//!   `summary` says why a workflow failed.
//!
//! What its agents say and do is not in the output: [`super::workflow_transcript`]
//! reads it where `transcriptDir` in the call's result says it is.

use serde_json::Value;
use workspace_protocol::agents::{
    ChatItemBody, ToolStatus, WorkflowAgent, WorkflowAgentStatus, WorkflowPhase,
};

use super::claude::{count, one_line, task_usage, HANDBACK_TOOL};
use super::{plain_id, SubagentProgress};

/// Agents of one workflow that are kept; the others are only counted.
const MAX_AGENTS: usize = 200;
const MAX_PHASES: usize = 50;
const MAX_NAME_CHARS: usize = 120;
/// Longest preview of a task, an activity, an answer or an error.
const MAX_LINE_CHARS: usize = 240;
/// Longest path taken for `transcriptDir`.
const MAX_DIR_BYTES: usize = 4096;

/// News of a workflow. Only what is there changes.
#[derive(Debug, Clone, PartialEq, Default)]
pub struct WorkflowProgress {
    pub name: Option<String>,
    pub description: Option<String>,
    /// The provider says it has begun.
    pub started: bool,
    pub tool_uses: Option<u32>,
    pub tokens: Option<u64>,
    pub duration_ms: Option<u64>,
    pub phases: Vec<WorkflowPhase>,
    /// Those there is news of. Each replaces the one with its `index`.
    pub agents: Vec<WorkflowAgent>,
    /// Tool calls made so far, by the agent's `index`.
    pub calls: Vec<(u32, u32)>,
    /// Agents the provider left out of its list.
    pub omitted: u32,
    /// Why it failed.
    pub error: Option<String>,
}

/// Where the result of the call says that the agents' transcripts are written.
pub fn folder(result: &Value) -> Option<String> {
    let dir = result["transcriptDir"].as_str()?;
    (!dir.is_empty() && dir.len() <= MAX_DIR_BYTES).then(|| dir.to_string())
}

fn line(value: &Value, limit: usize) -> Option<String> {
    let text = one_line(value.as_str()?, limit);
    (!text.is_empty()).then_some(text)
}

/// What a `task_started`, `task_progress` or `task_notification` line says of
/// the workflow it is about.
pub fn read(message: &Value) -> WorkflowProgress {
    let SubagentProgress {
        tool_uses,
        tokens,
        duration_ms,
        ..
    } = task_usage(&message["usage"]);
    let mut news = WorkflowProgress {
        name: line(&message["workflow_name"], MAX_NAME_CHARS),
        tool_uses,
        tokens,
        duration_ms,
        omitted: count(&message["workflow_progress_omitted"]).unwrap_or(0),
        ..WorkflowProgress::default()
    };
    if message["subtype"] == "task_started" {
        news.started = true;
        // On a progress line `description` is the agent that moved last.
        news.description = line(&message["description"], MAX_LINE_CHARS);
    }
    if message["subtype"] == "task_notification" && message["status"] == "failed" {
        // The lines after the first are where in the script it was.
        let said = message["summary"]
            .as_str()
            .and_then(|text| text.lines().next());
        news.error = said.map(|text| one_line(text, MAX_LINE_CHARS));
    }
    for entry in message["workflow_progress"]
        .as_array()
        .into_iter()
        .flatten()
    {
        let Some(index) = count(&entry["index"]) else {
            continue;
        };
        match entry["type"].as_str() {
            Some("workflow_phase") => {
                if let Some(title) = line(&entry["title"], MAX_NAME_CHARS) {
                    news.phases.push(WorkflowPhase { index, title });
                }
            }
            Some("workflow_agent") => news.agents.extend(agent(index, entry)),
            _ => {}
        }
    }
    let calls = message["workflow_agent_tool_calls"].as_array();
    news.calls = calls
        .into_iter()
        .flatten()
        .filter_map(|entry| Some((count(&entry["index"])?, count(&entry["toolCalls"])?)))
        .collect();
    news
}

/// `None` for a state this does not know: better no news than a wrong one.
fn agent(index: u32, entry: &Value) -> Option<WorkflowAgent> {
    let started_at_ms = entry["startedAt"].as_u64();
    let status = match entry["state"].as_str()? {
        "start" if started_at_ms.is_none() => WorkflowAgentStatus::Waiting,
        "start" | "progress" => WorkflowAgentStatus::Running,
        "done" => WorkflowAgentStatus::Done,
        "error" if entry["endedWithRun"].is_string() => WorkflowAgentStatus::Stopped,
        "error" => WorkflowAgentStatus::Failed,
        _ => return None,
    };
    // Handing its report back is the end of its work, not a part of it.
    let working = status == WorkflowAgentStatus::Running && entry["lastToolName"] != HANDBACK_TOOL;
    Some(WorkflowAgent {
        index,
        id: entry["agentId"]
            .as_str()
            .filter(|id| plain_id(id))
            .map(str::to_string),
        label: line(&entry["label"], MAX_NAME_CHARS),
        phase: count(&entry["phaseIndex"]),
        status,
        model: line(&entry["model"], MAX_NAME_CHARS),
        prompt: line(&entry["promptPreview"], MAX_LINE_CHARS),
        tool: line(&entry["lastToolName"], MAX_NAME_CHARS).filter(|_| working),
        activity: line(&entry["lastToolSummary"], MAX_LINE_CHARS).filter(|_| working),
        started_at_ms,
        tool_uses: count(&entry["toolCalls"]),
        tokens: entry["tokens"].as_u64(),
        duration_ms: entry["durationMs"].as_u64(),
        result: line(&entry["resultPreview"], MAX_LINE_CHARS),
        error: line(&entry["error"], MAX_LINE_CHARS)
            .filter(|_| status == WorkflowAgentStatus::Failed),
    })
}

/// Brings the item of a workflow up to date.
pub fn apply(body: &mut ChatItemBody, news: WorkflowProgress, now_ms: u64) {
    let ChatItemBody::Workflow {
        name,
        description,
        status,
        started_at_ms,
        phases,
        agents,
        agents_omitted,
        tool_uses,
        tokens,
        duration_ms,
        error,
    } = body
    else {
        return;
    };
    if let Some(said) = news.name {
        *name = said;
    }
    if news.description.is_some() {
        *description = news.description;
    }
    if news.started && started_at_ms.is_none() {
        *started_at_ms = Some(now_ms);
    }
    *tool_uses = news.tool_uses.or(*tool_uses);
    *tokens = news.tokens.or(*tokens);
    *duration_ms = news.duration_ms.or(*duration_ms);
    if news.error.is_some() {
        *error = news.error;
    }
    for phase in news.phases {
        let known = phases.iter().position(|known| known.index == phase.index);
        match known {
            Some(at) => phases[at] = phase,
            None if phases.len() < MAX_PHASES => phases.push(phase),
            None => {}
        }
    }
    let mut left_out = 0;
    for agent in news.agents {
        let known = agents.iter().position(|known| known.index == agent.index);
        match known {
            Some(at) => agents[at] = agent,
            None if agents.len() < MAX_AGENTS => agents.push(agent),
            None => left_out += 1,
        }
    }
    *agents_omitted = (*agents_omitted).max(news.omitted.saturating_add(left_out));
    for (index, calls) in news.calls {
        if let Some(known) = agents.iter_mut().find(|known| known.index == index) {
            known.tool_uses = Some(calls);
        }
    }
    // The last news can come after the end.
    close(agents, *status);
}

/// With the workflow over, no agent of it goes on. One the provider did not
/// speak of again was cut short: how it would have ended is not known.
pub fn close(agents: &mut [WorkflowAgent], outcome: ToolStatus) {
    if outcome == ToolStatus::Running {
        return;
    }
    for agent in agents {
        if matches!(
            agent.status,
            WorkflowAgentStatus::Waiting | WorkflowAgentStatus::Running
        ) {
            agent.status = WorkflowAgentStatus::Stopped;
            (agent.tool, agent.activity) = (None, None);
        }
    }
}

/// Bytes of previews its agents hold, which [`drop_previews`] frees.
pub fn previews_size(agents: &[WorkflowAgent]) -> usize {
    let size = |text: &Option<String>| text.as_ref().map_or(0, String::len);
    agents
        .iter()
        .map(|agent| size(&agent.prompt) + size(&agent.result) + size(&agent.error))
        .sum()
}

pub fn drop_previews(agents: &mut [WorkflowAgent]) {
    for agent in agents {
        (agent.prompt, agent.result, agent.error) = (None, None, None);
    }
}
