// Minimal wire-format types for the OpenAI and Anthropic APIs.
// They are intentionally permissive: unknown fields pass through untouched.

/* ---------------- OpenAI ---------------- */

export type OAContentPart =
  | { type: 'text'; text: string }
  | { type: 'image_url'; image_url: { url: string; detail?: string } }
  | { type: string; [k: string]: any };

export interface OAToolCall {
  id: string;
  type: 'function';
  function: { name: string; arguments: string };
  /** Provider-specific extras (e.g. Gemini thought signatures). */
  extra_content?: any;
}

export interface OAMessage {
  role: 'system' | 'developer' | 'user' | 'assistant' | 'tool';
  content?: string | OAContentPart[] | null;
  name?: string;
  tool_calls?: OAToolCall[];
  tool_call_id?: string;
  reasoning_content?: string;
  [k: string]: any;
}

export interface OATool {
  type: 'function';
  function: { name: string; description?: string; parameters?: any; strict?: boolean };
}

export interface OAChatRequest {
  model: string;
  messages: OAMessage[];
  stream?: boolean;
  stream_options?: { include_usage?: boolean };
  max_tokens?: number;
  max_completion_tokens?: number;
  temperature?: number;
  top_p?: number;
  stop?: string | string[];
  tools?: OATool[];
  tool_choice?: 'auto' | 'none' | 'required' | { type: 'function'; function: { name: string } };
  parallel_tool_calls?: boolean;
  reasoning_effort?: 'minimal' | 'low' | 'medium' | 'high' | string;
  response_format?: any;
  user?: string;
  [k: string]: any;
}

export interface OAUsage {
  prompt_tokens: number;
  completion_tokens: number;
  total_tokens: number;
  [k: string]: any;
}

export interface OAChatResponse {
  id: string;
  object: 'chat.completion';
  created: number;
  model: string;
  choices: {
    index: number;
    message: OAMessage;
    finish_reason: string | null;
  }[];
  usage?: OAUsage;
}

export interface OAChunk {
  id: string;
  object: 'chat.completion.chunk';
  created: number;
  model: string;
  choices: {
    index: number;
    delta: {
      role?: string;
      content?: string | null;
      reasoning_content?: string;
      tool_calls?: {
        index: number;
        id?: string;
        type?: 'function';
        function?: { name?: string; arguments?: string };
        extra_content?: any;
      }[];
    };
    finish_reason: string | null;
  }[];
  usage?: OAUsage | null;
}

/* ---------------- Anthropic ---------------- */

export type ANContentBlock =
  | { type: 'text'; text: string; [k: string]: any }
  | {
      type: 'image';
      source: { type: 'base64'; media_type: string; data: string } | { type: 'url'; url: string };
      [k: string]: any;
    }
  | { type: 'tool_use'; id: string; name: string; input: any; [k: string]: any }
  | {
      type: 'tool_result';
      tool_use_id: string;
      content?: string | ANContentBlock[];
      is_error?: boolean;
      [k: string]: any;
    }
  | { type: 'thinking'; thinking: string; signature?: string; [k: string]: any }
  | { type: string; [k: string]: any };

export interface ANMessage {
  role: 'user' | 'assistant';
  content: string | ANContentBlock[];
}

export interface ANTool {
  name: string;
  description?: string;
  input_schema: any;
  [k: string]: any;
}

export interface ANRequest {
  model: string;
  messages: ANMessage[];
  system?: string | { type: 'text'; text: string; [k: string]: any }[];
  max_tokens: number;
  stream?: boolean;
  temperature?: number;
  top_p?: number;
  top_k?: number;
  stop_sequences?: string[];
  tools?: ANTool[];
  tool_choice?: { type: 'auto' | 'any' | 'none' | 'tool'; name?: string; disable_parallel_tool_use?: boolean };
  thinking?: { type: 'enabled'; budget_tokens: number } | { type: 'disabled' };
  metadata?: { user_id?: string };
  [k: string]: any;
}

export interface ANUsage {
  input_tokens: number;
  output_tokens: number;
  cache_creation_input_tokens?: number;
  cache_read_input_tokens?: number;
}

export interface ANResponse {
  id: string;
  type: 'message';
  role: 'assistant';
  model: string;
  content: ANContentBlock[];
  stop_reason: string | null;
  stop_sequence: string | null;
  usage: ANUsage;
}
