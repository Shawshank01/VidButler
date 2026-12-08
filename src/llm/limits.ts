// Every tunable limit of the AI mode in one place.

// Conversation
export const MAX_AGENT_STEPS = 8;            // model calls per user message
export const MAX_TOOL_RESULT_CHARS = 30000;  // tool output kept in the model's context
export const MAX_HISTORY_MESSAGES = 40;
export const MAX_USER_MESSAGE_CHARS = 4000;

// Settings
export const MAX_API_KEY_CHARS = 500;

// Tools
export const MAX_DELETE_FILES = 20;
export const MAX_LISTED_FILES = 50;
export const MAX_CLIP_TIMESTAMP_MS = Math.floor(Number.MAX_SAFE_INTEGER / 1000); // safe in FFmpeg microseconds
export const MAX_TRANSCRIPT_FILE_BYTES = 4 * 1024 * 1024;
export const MAX_TRANSCRIPT_PAGE_CHARS = 10_000;
export const MAX_TRANSCRIPT_PAGE_READS = 6;
export const MIN_TRANSCRIPT_INPUT_CHARS = 1_000;
export const MAX_TRANSCRIPT_INPUT_CHARS = 60_000;
export const MAX_SMALL_TRANSCRIPT_INPUT_CHARS = 3_000;
export const MAX_TRANSCRIPT_NOTE_TARGET_CHARS = 2_000;
// Permit JSON escaping of caption text and leave room for timestamps and pagination metadata.
export const MAX_TRANSCRIPT_RESULT_CHARS = 2 * MAX_TRANSCRIPT_INPUT_CHARS + 1024;

// Waiting for the user
export const CONFIRMATION_TIMEOUT_MS = 5 * 60 * 1000;

// Network (milliseconds)
export const MODEL_REQUEST_TIMEOUT_MS = 240000;
export const LOCAL_MODEL_REQUEST_TIMEOUT_MS = 300000; // local models can be slow to load
export const CONNECTION_TEST_TIMEOUT_MS = 15000;
export const CONTEXT_DISCOVERY_TIMEOUT_MS = 2000;
export const CLIP_PROBE_TIMEOUT_MS = 15000;
export const MAX_RETRY_AFTER_MS = 60 * 1000;
export const RATE_LIMIT_RETRIES = 2;
