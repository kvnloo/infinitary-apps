import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { zstdDecompressSync } from "node:zlib";
import type { Context, Model, TranscriptContext } from "@earendil-works/pi-ai";
import {
  closeOpenAICodexWebSocketSessions,
  getOpenAICodexWebSocketDebugStats,
  resetOpenAICodexWebSocketDebugStats,
  streamSimple as streamCodex,
} from "@earendil-works/pi-ai/api/openai-codex-responses";
import { OPENAI_CODEX_MODELS } from "@earendil-works/pi-ai/providers/openai-codex.models";
import { afterEach, describe, expect, it, vi } from "vitest";
import { WebSocketServer } from "ws";
import { responseFrame, sendCustomStream } from "../../../tests/helpers/customApiDialect";

const transcript = (messages: Context["messages"]): TranscriptContext =>
  ({ messages }) as TranscriptContext;

const CLAIMS = { "https://api.openai.com/auth": { chatgpt_account_id: "account-ws-recovery" } };
const SIGN_IN = `e30.${Buffer.from(JSON.stringify(CLAIMS)).toString("base64url")}.c2lnbmVk`;

const servers: { server: Server; wss: WebSocketServer }[] = [];
afterEach(async () => {
  vi.restoreAllMocks();
  closeOpenAICodexWebSocketSessions();
  resetOpenAICodexWebSocketDebugStats();
  for (const { server, wss } of servers.splice(0)) {
    for (const client of wss.clients) client.terminate();
    await new Promise<void>((resolve) => wss.close(() => resolve()));
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

type WsMode = "reject" | "ok" | "drop-1012-mid-stream";

type WsRequestRecord = {
  previous_response_id?: string;
  input?: unknown[];
};

function responseEvents(responseId: string, text: string) {
  const item = {
    type: "message",
    id: `msg_${responseId}`,
    role: "assistant",
    status: "completed",
    content: [{ type: "output_text", text }],
  };
  return [
    { type: "response.created", response: { id: responseId, status: "in_progress" } },
    {
      type: "response.output_item.added",
      output_index: 0,
      item: { ...item, status: "in_progress" },
    },
    {
      type: "response.output_text.delta",
      output_index: 0,
      item_id: item.id,
      content_index: 0,
      delta: text,
    },
    { type: "response.output_item.done", output_index: 0, item },
    {
      type: "response.completed",
      response: {
        id: responseId,
        status: "completed",
        output: [item],
        usage: { input_tokens: 100, output_tokens: 10, total_tokens: 110 },
      },
    },
  ];
}

async function codexEndpoint() {
  let wsMode: WsMode = "reject";
  let wsAttempts = 0;
  let sseRequests = 0;
  let seq = 0;
  const wsBodies: WsRequestRecord[] = [];
  const sseBodies: Record<string, unknown>[] = [];

  const wss = new WebSocketServer({ noServer: true });
  wss.on("connection", (ws) => {
    ws.on("message", (raw) => {
      const parsed = JSON.parse(raw.toString()) as WsRequestRecord;
      wsBodies.push(parsed);
      const id = `resp_ws_${++seq}`;
      const events = responseEvents(id, `ws-reply-${seq}`);
      if (wsMode === "drop-1012-mid-stream") {
        ws.send(JSON.stringify(events[0]));
        ws.close(1012, "service_restart");
        return;
      }
      for (const event of events) ws.send(JSON.stringify(event));
    });
  });

  const server = createServer(async (req: IncomingMessage, res: ServerResponse) => {
    sseRequests += 1;
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(chunk);
    const sent = Buffer.concat(chunks);
    const plain = req.headers["content-encoding"] === "zstd" ? zstdDecompressSync(sent) : sent;
    sseBodies.push(JSON.parse(plain.toString()) as Record<string, unknown>);
    const id = `resp_sse_${++seq}`;
    sendCustomStream(res, responseEvents(id, `sse-reply-${seq}`).map(responseFrame).join(""));
  });

  server.on("upgrade", (req, socket, head) => {
    wsAttempts += 1;
    if (wsMode === "reject") {
      socket.write("HTTP/1.1 503 Service Unavailable\r\nConnection: close\r\n\r\n");
      socket.destroy();
      return;
    }
    wss.handleUpgrade(req, socket, head, (ws) => wss.emit("connection", ws, req));
  });

  servers.push({ server, wss });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("Missing endpoint address");

  const listed = OPENAI_CODEX_MODELS["gpt-6.3-astra"];
  if (!listed) throw new Error("Pi's catalog no longer lists gpt-6.3-astra");
  const model = {
    ...listed,
    baseUrl: `http://127.0.0.1:${address.port}/backend-api`,
  } as Model<"openai-codex-responses">;

  return {
    model,
    setWsMode: (next: WsMode) => {
      wsMode = next;
    },
    get wsAttempts() {
      return wsAttempts;
    },
    get sseRequests() {
      return sseRequests;
    },
    wsBodies,
    sseBodies,
  };
}

describe("Codex WebSocket fallback recovery", () => {
  it("recovers back to WebSocket and delta continuation after a transient failure and backs off exponentially while broken", async () => {
    let now = 1_700_000_000_000;
    vi.spyOn(Date, "now").mockImplementation(() => now);

    const endpoint = await codexEndpoint();
    const sessionId = "session-ws-recovery-1";
    const messages: Context["messages"] = [];
    const sendTurn = async (text: string) => {
      messages.push({ role: "user", content: text, timestamp: now });
      const reply = await streamCodex(endpoint.model, transcript([...messages]), {
        apiKey: SIGN_IN,
        sessionId,
        maxRetries: 0,
        transport: "auto",
      }).result();
      messages.push(reply);
      return reply;
    };

    // Turn 1: WebSocket connect fails -> falls back to SSE for this turn, activates 30 s backoff.
    endpoint.setWsMode("reject");
    const turn1 = await sendTurn("turn-1-with-large-context");
    expect(turn1.stopReason).toBe("stop");
    expect(endpoint.wsAttempts).toBe(1);
    expect(endpoint.sseRequests).toBe(1);
    expect(getOpenAICodexWebSocketDebugStats(sessionId)?.websocketFallbackActive).toBe(true);

    // Turn 2 (+10 s, inside 30 s backoff): stays on SSE without hammering WebSocket.
    now += 10_000;
    const turn2 = await sendTurn("turn-2-during-backoff");
    expect(turn2.stopReason).toBe("stop");
    expect(endpoint.wsAttempts).toBe(1);
    expect(endpoint.sseRequests).toBe(2);

    // Turn 3 (+21 s -> 31 s after failure 1): probes WebSocket once, fails again, doubles backoff to 60 s.
    now += 21_000;
    const turn3 = await sendTurn("turn-3-second-failure");
    expect(turn3.stopReason).toBe("stop");
    expect(endpoint.wsAttempts).toBe(2);
    expect(endpoint.sseRequests).toBe(3);

    // Turn 4 (+40 s, inside 60 s backoff): still stays on SSE.
    now += 40_000;
    const turn4 = await sendTurn("turn-4-still-in-60s-backoff");
    expect(turn4.stopReason).toBe("stop");
    expect(endpoint.wsAttempts).toBe(2);
    expect(endpoint.sseRequests).toBe(4);

    // Turn 5 (+21 s -> 61 s after failure 2): network is healthy again -> recovers to WebSocket!
    endpoint.setWsMode("ok");
    now += 21_000;
    const turn5 = await sendTurn("turn-5-recovered");
    expect(turn5.stopReason).toBe("stop");
    expect(endpoint.wsAttempts).toBe(3);
    expect(endpoint.sseRequests).toBe(4);
    expect(endpoint.wsBodies).toHaveLength(1);
    expect(getOpenAICodexWebSocketDebugStats(sessionId)?.websocketFallbackActive).toBe(false);

    // Turn 6: reuses the live WebSocket and sends only the incremental delta via previous_response_id.
    now += 1_000;
    const turn6 = await sendTurn("turn-6-delta-only");
    expect(turn6.stopReason).toBe("stop");
    expect(endpoint.wsAttempts).toBe(3);
    expect(endpoint.sseRequests).toBe(4);
    expect(endpoint.wsBodies).toHaveLength(2);
    const deltaRequest = endpoint.wsBodies[1];
    expect(deltaRequest?.previous_response_id).toBe("resp_ws_5");
    expect(deltaRequest?.input).toHaveLength(1);
    const stats = getOpenAICodexWebSocketDebugStats(sessionId);
    expect(stats?.connectionsReused).toBe(1);
    expect(stats?.deltaRequests).toBe(1);
  });

  it("recovers after a mid-stream 1012 close and clears fallback state when the session closes", async () => {
    let now = 1_700_000_000_000;
    vi.spyOn(Date, "now").mockImplementation(() => now);

    const endpoint = await codexEndpoint();
    const sessionId = "session-ws-1012-recovery";

    // Server closes with code 1012 mid-stream after response.created.
    endpoint.setWsMode("drop-1012-mid-stream");
    const dropped = await streamCodex(
      endpoint.model,
      transcript([{ role: "user", content: "first", timestamp: now }]),
      { apiKey: SIGN_IN, sessionId, maxRetries: 0, transport: "auto" },
    ).result();
    expect(dropped.stopReason).toBe("error");
    expect(getOpenAICodexWebSocketDebugStats(sessionId)?.websocketFallbackActive).toBe(true);

    // After backoff expires and WebSocket works again, the session recovers back to WebSocket.
    endpoint.setWsMode("ok");
    now += 31_000;
    const recovered = await streamCodex(
      endpoint.model,
      transcript([{ role: "user", content: "retry", timestamp: now }]),
      { apiKey: SIGN_IN, sessionId, maxRetries: 0, transport: "auto" },
    ).result();
    expect(recovered.stopReason).toBe("stop");
    expect(endpoint.sseRequests).toBe(0);
    expect(getOpenAICodexWebSocketDebugStats(sessionId)?.websocketFallbackActive).toBe(false);

    // Closing the session also clears any active fallback state.
    endpoint.setWsMode("reject");
    closeOpenAICodexWebSocketSessions(sessionId);
    await streamCodex(
      endpoint.model,
      transcript([{ role: "user", content: "fail-before-close", timestamp: now }]),
      { apiKey: SIGN_IN, sessionId, maxRetries: 0, transport: "auto" },
    ).result();
    expect(getOpenAICodexWebSocketDebugStats(sessionId)?.websocketFallbackActive).toBe(true);
    closeOpenAICodexWebSocketSessions(sessionId);
    expect(getOpenAICodexWebSocketDebugStats(sessionId)?.websocketFallbackActive).toBe(false);
  });
});
