import { spawn } from "node:child_process";
import type { Readable, Writable } from "node:stream";
import { StringDecoder } from "node:string_decoder";
import { useEffect, useRef, useState, type Dispatch, type SetStateAction } from "react";
import { roomAlert, type PromptImage, type RoomAlert } from "@multicode/protocol";
import { alertContext } from "@multicode/protocol/room-reducer";
import { append, applyLogLine, applyUiEvent, initialSession, type SessionState } from "../session-model.js";
import { encodeUiInput, uiEventsFdEnv, type UiEvent } from "../ui-events.js";
import { sanitizeTerminalOutput } from "./text.js";

export interface InteractiveCliOptions {
  entryPath: string;
  cwd?: string;
  name?: string;
}

export interface SessionProcess {
  stdout: Readable;
  stderr: Readable;
  stdin: Writable;
  /** Structured room events (see ui-events.ts); absent when the child cannot provide them. */
  events?: Readable | null;
  exitCode: number | null;
  signalCode: NodeJS.Signals | null;
  kill(signal?: NodeJS.Signals): boolean;
  once(event: "error", listener: (error: Error) => void): this;
  once(event: "exit", listener: (code: number | null, signal: NodeJS.Signals | null) => void): this;
}

/** `env` is added to the room process's environment: how a join gets its invite (`joinInviteEnv`) without putting it in the command line. */
export type SpawnSession = (args: string[], env?: Record<string, string>) => SessionProcess;

export function defaultSpawn(options: InteractiveCliOptions): SpawnSession {
  return (args, env = {}) => {
    const child = spawn(process.execPath, [options.entryPath, ...args], {
      cwd: options.cwd ?? process.cwd(),
      env: { ...childEnvironment(process.env), ...env, NO_COLOR: "1", MULTICODE_TUI_CHILD: "1", [uiEventsFdEnv]: "3" },
      stdio: ["pipe", "pipe", "pipe", "pipe"],
    });
    return Object.assign(child, { events: child.stdio[3] as Readable | null }) as unknown as SessionProcess;
  };
}

/** The room process prints plain text; FORCE_COLOR would override NO_COLOR and make Node warn. */
function childEnvironment(source: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const { FORCE_COLOR: _force, ...rest } = source;
  return rest;
}

/** Splits one stream into lines; use one reader per stream so partial lines never mix. */
export function lineReader(onLines: (lines: string[]) => void): (chunk: unknown) => void {
  // A multi-byte character can be split across two reads; the decoder holds the first half.
  const decoder = new StringDecoder("utf8");
  let buffered = "";
  return (chunk) => {
    buffered += Buffer.isBuffer(chunk) ? decoder.write(chunk) : String(chunk);
    const lines = buffered.split("\n");
    buffered = lines.pop() ?? "";
    if (lines.length) onLines(lines);
  };
}

interface RoomSession {
  session: SessionState;
  setSession: Dispatch<SetStateAction<SessionState>>;
  /** Writes one line of input (a prompt or slash command) to the room process; `images` go with a prompt. */
  send(text: string, images?: readonly PromptImage[]): void;
  /**
   * Resets the session to `initial` and spawns the room process with `args` (and `env` added to its environment). When
   * it exits, `ended` decides what follows: true keeps the TUI open (to try again, say); otherwise the TUI exits.
   */
  start(args: string[], initial: SessionState, env?: Record<string, string>, ended?: (code: number) => boolean): void;
  /** Asks the room process to leave the room (a host's ends it for everyone), or exits when none is running. */
  leave(): void;
}

/** How long a room process gets to leave cleanly before it is stopped with a signal. */
export const leaveGraceMs = 5_000;

/**
 * The room process behind the TUI: spawns it, folds its log lines and UI events
 * into SessionState, rings alerts, and ends the session when it exits. This is
 * the seam a different transport (such as a loopback RoomClient) replaces.
 */
export function useRoomSession({ spawnSession, onAlert, onExit, exit }: {
  spawnSession: SpawnSession;
  onAlert: (alert: RoomAlert) => void;
  onExit?: ((code: number) => void) | undefined;
  exit: () => void;
}): RoomSession {
  const [session, setSession] = useState<SessionState>(() => initialSession());
  const child = useRef<SessionProcess | undefined>(undefined);
  const hosting = useRef(false);

  useEffect(() => () => {
    if (child.current?.exitCode === null && child.current.signalCode === null) child.current.kill("SIGTERM");
  }, []);

  const send = (text: string, images?: readonly PromptImage[]): void => { child.current?.stdin.write(encodeUiInput(text, images)); };

  const start = (args: string[], initial: SessionState, env?: Record<string, string>, ended?: (code: number) => boolean): void => {
    setSession(initial);
    hosting.current = args[0] === "host";
    const running = env ? spawnSession(args, env) : spawnSession(args);
    child.current = running;
    // A write racing the process's exit fails with EPIPE; unheard, that error would end the TUI. The exit says why.
    running.stdin.on("error", () => undefined);
    const logs = (lines: string[]): void => setSession((current) => lines.reduce((state, line) => applyLogLine(state, sanitizeTerminalOutput(line)), current));
    running.stdout.on("data", lineReader(logs));
    running.stderr.on("data", lineReader(logs));
    running.events?.on("data", lineReader((lines) => setSession((current) => lines.reduce((state, line) => {
      let event: UiEvent;
      try { event = JSON.parse(line) as UiEvent; } catch { return state; }
      if (event.kind === "room") {
        const alert = roomAlert(event.message, alertContext(state.room));
        if (alert) queueMicrotask(() => onAlert(alert));
      }
      return applyUiEvent(state, event);
    }, current))));
    let finished = false;
    const finish = (code: number, text: string): void => {
      // A process can report both an error and its exit; the session ends once.
      if (finished) return;
      finished = true;
      setSession((current) => ({ ...append(current, { kind: "log", level: code === 0 ? "info" : "error", text }), connection: "ended", room: { ...current.room, activePrompt: null, activeTurns: [], streams: [], tools: [], approvals: [], questions: [] }, outputs: {} }));
      if (child.current === running) child.current = undefined;
      // After a render, so `ended` sees the lines the process printed last (why a join failed, say).
      setTimeout(() => {
        if (ended?.(code)) return;
        onExit?.(code);
        exit();
      }, 50);
    };
    running.once("error", (error) => finish(1, error.message));
    running.once("exit", (code, signal) => finish(code ?? (signal === "SIGINT" || signal === "SIGTERM" ? 0 : 1), `Session ended${code && code !== 0 ? ` (exit ${code})` : ""}`));
  };

  // A host is told to end the room and a participant's input ends, which each takes as leaving. A signal would do, but
  // on Windows Node kills the process outright: the room isn't ended, so participants wait out the host's away window,
  // and the checkout stays locked. The signal is kept for a process that hasn't left by the time the grace runs out.
  const leave = (): void => {
    const running = child.current;
    if (!running) { exit(); return; }
    if (hosting.current) running.stdin.write(encodeUiInput("/end"));
    running.stdin.end();
    setTimeout(() => { if (child.current === running) running.kill("SIGINT"); }, leaveGraceMs).unref?.();
  };

  return { session, setSession, send, start, leave };
}
