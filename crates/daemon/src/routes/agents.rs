//! `/api/agents`: agent providers, terminal sessions and chat sessions. See
//! `docs/features/agents.md`.

use axum::{
    extract::{
        rejection::{JsonRejection, QueryRejection},
        Path, Query, State,
    },
    http::StatusCode,
    routing::{delete, get, post, put},
    Json, Router,
};
use workspace_protocol::agents::{
    AdoptWorktree, AnswerPermission, AnswerQuestion, ChatCleanup, ChatCleanupQuery, ChatCommand,
    ChatCommandsQuery, ChatItem, ChatSession, ChatSettings, ChatSettingsPatch, ChatTranscript,
    ForkChat, LoginStarted, OpenChats, PermissionDetail, Provider, ProviderModels, RefreshMcp,
    RenameChat, RunShell, SendChatMessage, Session, SetChatEffort, SetChatMode, SetChatModel,
    SetContinueAtReset, ShowModel, SpawnedWorktree, StartChat, StartSession,
};

use workspace_core::agents::{chat::Sent, now_ms};
use workspace_protocol::agents::WorkflowTranscript;

use crate::{error::ApiFailure, ApiResult, AppState};

pub fn router() -> Router<AppState> {
    Router::new()
        .route("/providers", get(providers))
        .route("/models", get(models))
        .route("/models/shown", put(show_model))
        .route("/providers/{id}/login", post(login))
        .route("/providers/{id}/logout", post(logout))
        .route("/sessions", get(sessions).post(start))
        .route("/sessions/{id}", delete(forget))
        .route("/spawned", get(spawned))
        .route("/commands", get(commands))
        .route(
            "/chat-settings",
            get(chat_settings).patch(update_chat_settings),
        )
        .route("/chat-cleanup", get(chat_cleanup))
        .route("/open-chats", post(open_chats))
        .route("/chats/{id}/typing", post(typing_in_chat))
        .route("/chats/{id}/seen", post(chat_seen))
        .route("/chats", get(chats).post(start_chat))
        .route("/chats/{id}", get(chat).delete(remove_chat))
        .route("/chats/{id}/messages", post(send_message))
        .route("/chats/{id}/queue/{queue_id}", delete(withdraw_message))
        .route("/chats/{id}/interrupt", post(interrupt_chat))
        .route("/chats/{id}/stop", post(stop_chat))
        .route("/chats/{id}/mode", post(set_chat_mode))
        .route("/chats/{id}/worktrees", post(adopt_worktree))
        .route("/chats/{id}/model", post(set_chat_model))
        .route("/chats/{id}/effort", post(set_chat_effort))
        .route("/chats/{id}/mcp", post(refresh_mcp))
        .route("/chats/{id}/continue-at-reset", post(continue_at_reset))
        .route("/chats/{id}/title", post(rename_chat))
        .route("/chats/{id}/fork", post(fork_chat))
        .route(
            "/chats/{id}/permissions/{request_id}",
            get(whole_request).post(answer_permission),
        )
        .route("/chats/{id}/questions/{request_id}", post(answer_question))
        .route(
            "/chats/{id}/workflows/{item_id}/agents/{index}",
            get(workflow_agent),
        )
        .route("/chats/{id}/shell", post(run_shell))
        .route("/chats/{id}/shell/{item_id}/stop", post(stop_shell))
}

/// A JSON body, with a malformed one answered in the usual error shape.
fn json<T>(body: Result<Json<T>, JsonRejection>) -> ApiResult<T> {
    let Json(value) = body.map_err(|rejection| ApiFailure::invalid(rejection.body_text()))?;
    Ok(value)
}

async fn providers(State(core): State<AppState>) -> Json<Vec<Provider>> {
    Json(core.agents.providers().await)
}

/// Query of `GET /api/agents/models`.
#[derive(serde::Deserialize)]
struct ModelsQuery {
    /// Ask every CLI again instead of using a list had a moment ago.
    #[serde(default)]
    refresh: bool,
}

async fn models(
    State(core): State<AppState>,
    query: Result<Query<ModelsQuery>, QueryRejection>,
) -> ApiResult<Json<Vec<ProviderModels>>> {
    let Query(query) = query.map_err(|rejection| ApiFailure::invalid(rejection.body_text()))?;
    Ok(Json(core.agents.models(query.refresh).await))
}

async fn show_model(
    State(core): State<AppState>,
    body: Result<Json<ShowModel>, JsonRejection>,
) -> ApiResult<StatusCode> {
    let request = json(body)?;
    core.agents
        .show_model(&request.provider, &request.model, request.shown)?;
    Ok(StatusCode::NO_CONTENT)
}

async fn login(
    State(core): State<AppState>,
    Path(id): Path<String>,
) -> ApiResult<Json<LoginStarted>> {
    Ok(Json(core.agents.login(&id).await?))
}

async fn logout(
    State(core): State<AppState>,
    Path(id): Path<String>,
) -> ApiResult<Json<LoginStarted>> {
    Ok(Json(core.agents.logout(&id).await?))
}

async fn sessions(State(core): State<AppState>) -> Json<Vec<Session>> {
    Json(core.agents.sessions().await)
}

async fn commands(
    State(core): State<AppState>,
    request: Result<Query<ChatCommandsQuery>, QueryRejection>,
) -> ApiResult<Json<Vec<ChatCommand>>> {
    let Query(request) = request.map_err(|rejection| ApiFailure::invalid(rejection.body_text()))?;
    Ok(Json(
        core.agents
            .chat
            .commands(&request.provider, &request.worktree),
    ))
}

async fn spawned(State(core): State<AppState>) -> Json<Vec<SpawnedWorktree>> {
    Json(core.agents.spawned())
}

async fn start(
    State(core): State<AppState>,
    body: Result<Json<StartSession>, JsonRejection>,
) -> ApiResult<(StatusCode, Json<Session>)> {
    // Answer a malformed body in the same JSON error shape as everything else.
    let Json(request) = body.map_err(|rejection| ApiFailure::invalid(rejection.body_text()))?;
    Ok((StatusCode::CREATED, Json(core.agents.start(request).await?)))
}

async fn forget(State(core): State<AppState>, Path(id): Path<String>) -> ApiResult<StatusCode> {
    core.agents.forget(&id).await?;
    Ok(StatusCode::NO_CONTENT)
}

async fn chats(State(core): State<AppState>) -> Json<Vec<ChatSession>> {
    Json(core.agents.chat.sessions())
}

async fn start_chat(
    State(core): State<AppState>,
    body: Result<Json<StartChat>, JsonRejection>,
) -> ApiResult<(StatusCode, Json<ChatSession>)> {
    let session = core.agents.start_chat(json(body)?).await?;
    Ok((StatusCode::CREATED, Json(session)))
}

async fn chat(
    State(core): State<AppState>,
    Path(id): Path<String>,
) -> ApiResult<Json<ChatTranscript>> {
    Ok(Json(core.agents.chat.transcript(&id)?))
}

async fn workflow_agent(
    State(core): State<AppState>,
    Path((id, item_id, index)): Path<(String, String, u32)>,
) -> ApiResult<Json<WorkflowTranscript>> {
    let chat = &core.agents.chat;
    Ok(Json(chat.workflow_transcript(&id, &item_id, index).await?))
}

async fn send_message(
    State(core): State<AppState>,
    Path(id): Path<String>,
    body: Result<Json<SendChatMessage>, JsonRejection>,
) -> ApiResult<(StatusCode, Json<Option<ChatItem>>)> {
    let message = json(body)?;
    let queue_id = message.queue_id.as_deref();
    let sent = core
        .agents
        .chat
        .send_queued(&id, &message.text, &message.images, queue_id)
        .await?;
    Ok(match sent {
        Sent::Said(item) => (StatusCode::CREATED, Json(Some(*item))),
        // The agent works and holds the message: its item comes later.
        Sent::Held => (StatusCode::ACCEPTED, Json(None)),
    })
}

async fn withdraw_message(
    State(core): State<AppState>,
    Path((id, queue_id)): Path<(String, String)>,
) -> ApiResult<StatusCode> {
    core.agents.chat.withdraw(&id, &queue_id).await?;
    Ok(StatusCode::NO_CONTENT)
}

async fn interrupt_chat(
    State(core): State<AppState>,
    Path(id): Path<String>,
) -> ApiResult<StatusCode> {
    core.agents.chat.interrupt(&id)?;
    Ok(StatusCode::NO_CONTENT)
}

async fn set_chat_mode(
    State(core): State<AppState>,
    Path(id): Path<String>,
    body: Result<Json<SetChatMode>, JsonRejection>,
) -> ApiResult<Json<ChatSession>> {
    Ok(Json(core.agents.chat.set_mode(&id, json(body)?.mode)?))
}

async fn set_chat_model(
    State(core): State<AppState>,
    Path(id): Path<String>,
    body: Result<Json<SetChatModel>, JsonRejection>,
) -> ApiResult<Json<ChatSession>> {
    let model = json(body)?.model;
    Ok(Json(core.agents.set_chat_model(&id, model).await?))
}

async fn refresh_mcp(
    State(core): State<AppState>,
    Path(id): Path<String>,
    body: Result<Json<RefreshMcp>, JsonRejection>,
) -> ApiResult<Json<ChatSession>> {
    let reconnect = json(body)?.reconnect;
    Ok(Json(core.agents.chat.mcp(&id, reconnect.as_deref())?))
}

async fn set_chat_effort(
    State(core): State<AppState>,
    Path(id): Path<String>,
    body: Result<Json<SetChatEffort>, JsonRejection>,
) -> ApiResult<Json<ChatSession>> {
    let effort = json(body)?.effort;
    Ok(Json(core.agents.set_chat_effort(&id, effort).await?))
}

async fn rename_chat(
    State(core): State<AppState>,
    Path(id): Path<String>,
    body: Result<Json<RenameChat>, JsonRejection>,
) -> ApiResult<Json<ChatSession>> {
    Ok(Json(core.agents.chat.rename(&id, &json(body)?.title)?))
}

async fn fork_chat(
    State(core): State<AppState>,
    Path(id): Path<String>,
    body: Result<Json<ForkChat>, JsonRejection>,
) -> ApiResult<(StatusCode, Json<ChatSession>)> {
    let before = json(body)?.before_item;
    let copy = core.agents.chat.fork(&id, before.as_deref())?;
    Ok((StatusCode::CREATED, Json(copy)))
}

async fn adopt_worktree(
    State(core): State<AppState>,
    Path(id): Path<String>,
    body: Result<Json<AdoptWorktree>, JsonRejection>,
) -> ApiResult<Json<ChatSession>> {
    let path = json(body)?.path;
    Ok(Json(core.agents.adopt_worktree(&id, &path).await?))
}

async fn chat_settings(State(core): State<AppState>) -> Json<ChatSettings> {
    Json(core.agents.chat.settings())
}

async fn update_chat_settings(
    State(core): State<AppState>,
    body: Result<Json<ChatSettingsPatch>, JsonRejection>,
) -> ApiResult<Json<ChatSettings>> {
    Ok(Json(core.agents.chat.update_settings(json(body)?)?))
}

async fn chat_cleanup(
    State(core): State<AppState>,
    request: Result<Query<ChatCleanupQuery>, QueryRejection>,
) -> ApiResult<Json<ChatCleanup>> {
    let Query(request) = request.map_err(|rejection| ApiFailure::invalid(rejection.body_text()))?;
    Ok(Json(core.agents.chat.cleanup(request.days, now_ms())))
}

/// A window says which chats its tabs hold: those are in use.
async fn open_chats(
    State(core): State<AppState>,
    body: Result<Json<OpenChats>, JsonRejection>,
) -> ApiResult<StatusCode> {
    core.agents.chat.chats_open(&json(body)?.chats, now_ms());
    Ok(StatusCode::NO_CONTENT)
}

/// A person is writing to the chat: its agent is not shut down meanwhile.
async fn typing_in_chat(
    State(core): State<AppState>,
    Path(id): Path<String>,
) -> ApiResult<StatusCode> {
    core.agents.chat.typing(&id)?;
    Ok(StatusCode::NO_CONTENT)
}

async fn chat_seen(State(core): State<AppState>, Path(id): Path<String>) -> ApiResult<StatusCode> {
    core.agents.chat.seen(&id)?;
    Ok(StatusCode::NO_CONTENT)
}

async fn stop_chat(State(core): State<AppState>, Path(id): Path<String>) -> ApiResult<StatusCode> {
    core.agents.chat.stop(&id).await?;
    Ok(StatusCode::NO_CONTENT)
}

async fn remove_chat(
    State(core): State<AppState>,
    Path(id): Path<String>,
) -> ApiResult<StatusCode> {
    core.agents.chat.remove(&id).await?;
    Ok(StatusCode::NO_CONTENT)
}

/// All that a pending permission request asks for, when its `detail` is cut.
async fn whole_request(
    State(core): State<AppState>,
    Path((id, request_id)): Path<(String, String)>,
) -> ApiResult<Json<PermissionDetail>> {
    Ok(Json(core.agents.chat.whole_request(&id, &request_id)?))
}

async fn answer_permission(
    State(core): State<AppState>,
    Path((id, request_id)): Path<(String, String)>,
    body: Result<Json<AnswerPermission>, JsonRejection>,
) -> ApiResult<StatusCode> {
    core.agents.chat.answer(&id, &request_id, json(body)?)?;
    Ok(StatusCode::NO_CONTENT)
}

/// Answers, or dismisses, a question the agent asked the person.
async fn answer_question(
    State(core): State<AppState>,
    Path((id, request_id)): Path<(String, String)>,
    body: Result<Json<AnswerQuestion>, JsonRejection>,
) -> ApiResult<StatusCode> {
    core.agents
        .chat
        .answer_question(&id, &request_id, json(body)?)?;
    Ok(StatusCode::NO_CONTENT)
}

/// Runs a shell command of the person's in the chat's workspace.
async fn run_shell(
    State(core): State<AppState>,
    Path(id): Path<String>,
    body: Result<Json<RunShell>, JsonRejection>,
) -> ApiResult<(StatusCode, Json<ChatItem>)> {
    let item = core.agents.chat.run_shell(&id, &json(body)?.command)?;
    Ok((StatusCode::CREATED, Json(item)))
}

/// Whether the chat goes on by itself when a usage limit has reset.
async fn continue_at_reset(
    State(core): State<AppState>,
    Path(id): Path<String>,
    body: Result<Json<SetContinueAtReset>, JsonRejection>,
) -> ApiResult<Json<ChatSession>> {
    let on = json(body)?.on;
    Ok(Json(core.agents.chat.set_continue_at_reset(
        &id,
        on,
        now_ms(),
    )?))
}

async fn stop_shell(
    State(core): State<AppState>,
    Path((id, item_id)): Path<(String, String)>,
) -> ApiResult<StatusCode> {
    core.agents.chat.stop_shell(&id, &item_id)?;
    Ok(StatusCode::NO_CONTENT)
}
