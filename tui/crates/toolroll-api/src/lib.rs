//! Toolroll's engine API, typed: the client the terminal workbench reads and acts through (src/contracts/engine-api.ts).
pub mod client;
pub mod connection;
pub mod ergonomics;
pub mod handoff;
pub mod live_fleet;
pub mod model_helpers;
pub mod models;
pub mod sse;
pub mod task_builder;
pub mod task_overview;
pub mod term;
pub use ergonomics::{
    ChatTakeBackOutcome, DirectionAddOutcome, DirectionsListOutcome, StandingDirection,
};
pub use handoff::{
    agent_display_name, coordinator_display_name, format_relay_chain, relay_chip_name,
    AgentHandoffOutcome, AgentHandoffPreview, HandoffReadyAgent,
};
pub use live_fleet::{LiveFleetResponse, LiveFleetTile, LiveRunDiff, LiveRunDiffFile};
pub use task_builder::{BuilderPicker, TaskBuilder};

pub use client::{
    check_hello, connect_remote, redeem, said_of, ActOutcome, ApiError, ApprovalPingResult,
    CandidatePublication, ChatSendOutcome, Client, HandoffCandidate, LiveSignal,
    OpenCandidatePrOutcome, PresenceSnapshot, PromoteCandidateOutcome, ProposalActOutcome,
    RemoteInfo, TaskPresence,
};
pub use connection::{
    parse_connection_refusal, parse_disabled_connection, parse_disabled_metadata,
    parse_remote_connection, parse_remote_metadata, ConnectionAccess, ConnectionBinding,
    ConnectionError, ConnectionRefusal, ConnectionRole, DisabledConnection, RemoteCapabilities,
    RemoteConnection, CONNECTION_PROTOCOL, MAX_CONNECTION_METADATA_BYTES, REMOTE_TUI_COMMANDS,
};
pub use model_helpers::*;
pub use models::*;
pub use term::{Chunk, Held, TermEvent, TermSend, OUTPUT_BUDGET};
