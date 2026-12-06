// SPDX-License-Identifier: Apache-2.0
//
// nullpii mod: every prompt and every tool result goes through the local
// nullpii sidecar (`nullpii-gateway` with NULLPII_SIDECAR_TOKEN set) before
// Claude reads it, so personal data and secrets reach the model as
// placeholders. Real values go back into the arguments of the tools the
// sidecar's policy lists (`restoreTools` in the shared config file, by
// default the file tools that run on this machine), so files see what the
// user has. Any other tool gets a real value only on the user's word, asked
// in a dialog (Block / Send once / Allow all); with no one to answer
// (`claude -p`) its call is refused unless Allow all was given. A shell
// command never gets one. A call that writes a file and would still hold a
// placeholder the sidecar can no longer put back (from before a resume, or
// from a sidecar session that expired or restarted: the vault is never
// saved to disk) is asked about first, and refused with no one to answer.
// In auto mode Claude Code refuses a call whose arguments a hook changed, so
// there a call that needs real values put back or sent is refused up front,
// with no question, saying how to go on (#97).
//
// Fail closed: when the sidecar cannot be reached, a prompt is handed back
// to the user and a tool call is refused, instead of going out unmasked.
// The vault lives in the sidecar's memory; this mod keeps counts only, and
// the session's secret, which never leaves this process's memory.

import {
  CATEGORY_SHORT_NAMES,
  MODE_VERBS,
  type Mode,
  type PiiCommand,
  applyPiiCommand,
  describePolicyChange,
  formatPiiHelp,
  parsePiiCommand,
  piiCommandDescription,
  placeholderCategories,
  placeholdersToAsk,
  policyLoosening,
  shortName,
} from './categories.ts';
import { type ModState, formatDoctor, readDoctorStatus } from './doctor.ts';
import { type CauseWords, causeIn, progressBar } from './look.ts';
import { PADLOCK_COLUMNS, PADLOCK_ROWS, type PadlockTone, padlockCells } from './padlock.ts';
import {
  type ClearDestination,
  type MaskedKey,
  PLACEHOLDER,
  type Policy,
  RESULT_SHAPE_MISMATCH,
  addMasked,
  addSent,
  addedPlaceholders,
  asSent,
  asksAboutResultKeys,
  challengeNonce,
  clearDestination,
  emptyCounts,
  expectedProof,
  formatBand,
  formatPolicy,
  formatReport,
  hasPlaceholder,
  maskedKeys,
  olderRelease,
  optionFlag,
  optionString,
  placeholderGuide,
  readSidecarSelf,
  restorableArgs,
  runsWithPlaceholders,
  sameText,
  sidecarOrigin,
  substitutePlaceholders,
  touchesPolicyFile,
  unmaskKeys,
  writtenText,
} from './policy.ts';
import { formatPreview } from './preview.ts';

/** The manifest's default for `sidecar_url`, for an option saved empty. */
const DEFAULT_SIDECAR_URL = 'http://127.0.0.1:8787';
const SESSIONS_PATH = '/v1/sidecar/sessions/';
const STATUS_PATH = '/v1/sidecar/status';
const POLICY_PATH = '/v1/sidecar/policy';
const SHUTDOWN_PATH = '/v1/sidecar/shutdown';
/** How long the mod waits for an older sidecar it asked to stop to let go
 * of the address, and how often it looks. */
const SHUTDOWN_WAIT_MS = 15_000;
const SHUTDOWN_POLL_MS = 250;
/** Looks in a row (2 s at `SHUTDOWN_POLL_MS`) that must meet a failure
 * waiting does not change before the wait for that address ends early: a
 * sidecar on its way out can answer the challenge 503 for a moment as its
 * server closes, which reads like another program at the address. */
const LASTING_LOOKS = 8;
/** The debug line when that wait ended early. */
const WAIT_ENDED_LASTING =
  'nullpii: stopped waiting for the older sidecar to stop: the address keeps answering in a way waiting does not change';
/** The sidecar's answer to a request whose token it refuses. */
const UNAUTHORIZED = 401;
/** The start-up phases of a sidecar whose start is over, either way: only
 * such a sidecar may be replaced. */
const SETTLED_PHASES: ReadonlySet<string> = new Set(['ready', 'failed']);
/** The version of the policy this session made or accepted, sent with
 * every call: the sidecar answers 412 and does nothing once the policy has
 * changed since (the token alone can change it). */
const POLICY_VERSION_HEADER = 'x-nullpii-policy-version';
const POLICY_CHANGED = 412;
/** The answers of the dialog about a policy change this session did not make. */
const KEEP_POLICY = 'Keep the change';
const REVERT_POLICY = 'Put back the previous policy';
/** The tool `$.ui.ask` puts a question to the user through, and the
 * header the mod's own questions carry. */
const DIALOG_TOOL = 'AskUserQuestion';
const DIALOG_HEADER = 'nullpii';
/** Where the mod keeps the policy it last made or accepted, so a change
 * made between sessions is put to the user at the next one. */
const ACCEPTED_POLICY_KEY = 'acceptedPolicy';
/** The answers of the dialog that asks before masking a value in the
 * user's own prompt (a category whose mode is `ask`). */
const ASK_MASK = 'Mask';
const ASK_READABLE = 'Send readable';
const ASK_ALWAYS_READABLE = 'Always readable';
/** How much of a value the dialog shows. */
const ASK_PREVIEW_CHARS = 60;
/** The answers of the dialog that asks before a value goes out in clear: a
 * masked key of a tool result, or a call to a tool outside the policy's
 * `restoreTools`. Block comes first, so a quick confirm sends nothing. */
const BLOCK = 'Block';
const SEND_ONCE = 'Send once';
const ALLOW_ALL = 'Allow all';
/** How much of a value the mod's own question and its toasts show: the
 * whole value while it is `SHORT_WHOLE` characters or fewer, else its
 * first `SHORT_HEAD` and last `SHORT_TAIL` characters, with an ellipsis
 * between: enough to recognise the value, too little to carry it. */
const SHORT_WHOLE = 10;
const SHORT_HEAD = 3;
const SHORT_TAIL = 4;
const ELLIPSIS = '…';
/** The answers of the dialog that asks before masking is paused: keeping
 * it comes first, so a quick confirm keeps masking on. */
const KEEP_MASKING = 'Keep masking';
const PAUSE_MASKING = 'Pause masking';
/** The question that asks before masking is paused. */
const PAUSE_QUESTION =
  'Everything you send until nullpii is turned on again reaches Claude unmasked. Pause masking for this session?';
/** What any pause request that is not the person's own is told: only
 * their own typed command or the band's toggle can pause masking. */
const PAUSE_REFUSED = 'nullpii pauses masking only when you ask for it yourself at the prompt.';
/** The band's resume button, beside the padlock. */
const TOGGLE_KEY = 'nullpii-toggle';
/** The padlock's key, in the band. */
const LOCK_KEY = 'nullpii-lock';
const CHALLENGE_PATH = '/v1/sidecar/challenge';
const JSON_TYPE = { 'content-type': 'application/json' };
const SESSION_NOT_FOUND = 404;
const SESSION_EXISTS = 409;
/** The sidecar's answer to a `PUT` sessions once it has accepted a shutdown:
 * a session opened now would die with the process, so it refuses one. */
const SIDECAR_CLOSING = 503;
/** Proves to the sidecar that this mod opened the session. */
const SESSION_SECRET_HEADER = 'x-nullpii-session-secret';
const KEY_SUFFIX_RADIX = 36;
const NO_TOKEN =
  'no sidecar token: set it with /plugin configure (sidecar_token), or NULLPII_SIDECAR_TOKEN';
const NOT_LOOPBACK =
  'sidecar_url is not a local sidecar address (http:// on 127.0.0.1 or [::1], the address the gateway listens on, with an optional port and nothing after it): fix it with /plugin configure';
const UNREACHABLE =
  'nullpii-gateway did not answer at the sidecar address: start it with NULLPII_SIDECAR_TOKEN set (with npx, or the Docker image: start Docker first), or turn on the "Start the sidecar" option';
const NOT_JSON = 'the sidecar answered with something that is not JSON';
/** One phase of the start of a sidecar this session started: its packages
 * installing, the model downloading, the model loading. While the mod is
 * in one, nothing is sent (fail closed) and the band shows it. */
type StartupPhase = 'installing' | 'downloading' | 'loading';
/** How the band names each phase of the start. */
const PHASE_WORDS: Readonly<Record<StartupPhase, string>> = {
  installing: 'installing its packages',
  downloading: 'downloading the model',
  loading: 'loading the model',
};
/** The prefix of the band's phase line, and the whole line's shape. */
const STARTING_PREFIX = 'starting nullpii-gateway for this session';
const PHASE_LINE = /^starting nullpii-gateway for this session \(.*\)$/;
/** Parts of a hundred: how the model download's progress is worked out. */
const PERCENT = 100;
/** Cells of the progress bar in the line under the prompt, and in the band. */
const STATUS_BAR_CELLS = 6;
const BAND_BAR_CELLS = 12;
/** A file name the sidecar reports for the model download, shown in the
 * band only when it is a plain short one; anything else is left out. */
const SAFE_FILE_NAME = /^[\w.-]{1,64}$/;
const NOT_STARTED = 'the nullpii-gateway this session started did not answer in time';
/** The give-up lines for a sidecar this session started, which name the
 * phase it was in: dynamic texts the mod itself writes. */
const EXITED_LINE =
  /^the nullpii-gateway this session started exited while [a-z ]+: run its npx command \(README, Set up\) in a terminal to see why$/;
const WARMUP_FAILED_LINE =
  /^the nullpii-gateway this session started failed while [a-z ]+: run its npx command \(README, Set up\) in a terminal to see why$/;
const NOT_READY_LINE =
  /^the nullpii-gateway this session started did not get the model ready in time \(still [a-z ]+\)$/;
const NO_POLICY =
  'the sidecar reported no policy version: run nullpii-gateway 0.5.0 or later there';
/** The release of the packages the mod starts the sidecar from, and the
 * ONNX runtime that release is built and tested with, at exact versions
 * (their own dependencies are resolved by npx at the time). */
const GATEWAY_RELEASE = '0.6.0';
const ONNXRUNTIME_RELEASE = '1.30.0';
/** The command that starts the sidecar: the release's CLI, gateway and
 * ONNX runtime, with npx (no shell). */
const GATEWAY_ARGV = [
  'npx',
  '-y',
  '-p',
  `nullpii@${GATEWAY_RELEASE}`,
  '-p',
  `onnxruntime-node@${ONNXRUNTIME_RELEASE}`,
  '-p',
  `@lbroth/nullpii-gateway@${GATEWAY_RELEASE}`,
  'nullpii-gateway',
];
/** Where npx runs: the file system root, not the session's directory, so a
 * repository's `.npmrc` cannot pick the registry the gateway, which gets
 * the token, comes from. */
const GATEWAY_CWD = '/';
/** How long a sidecar the mod started may take to answer, and how often
 * the mod checks: the first start downloads the model. */
const STARTUP_WAIT_MS = 10 * 60 * 1000;
const STARTUP_POLL_MS = 2_000;
/** The port nullpii-gateway listens on when the address names none. */
const DEFAULT_SIDECAR_PORT = '8787';
const NOT_SIDECAR =
  'the process at the sidecar address did not prove it holds the sidecar token, so nothing was sent to it: run nullpii-gateway 0.5 or later there, with the same NULLPII_SIDECAR_TOKEN, or pick a free port in the Sidecar URL option (/plugin configure) if another program uses this address';
const TIMED_OUT = 'the sidecar took too long to answer';
/** Shown in place of an error text this mod did not write (a tool's, a
 * hook's, the host's): such a text can quote a value restored into a tool
 * call, or a sidecar answer. */
const HIDDEN_REASON = 'an unexpected error, whose text is not shown as it may hold personal data';
const TRY_REDACTED_ARGS = 'try [sample not stored]';
const TRY_USAGE =
  'Usage: /pii try <text>. Type the sample on the command, not in a menu dialog; only the masked result is kept.';
const TRY_SESSION_PREFIX = 'try-';
/** A masked key of a tool result holds a placeholder the sidecar does not
 * know: the key cannot be named to the user, so nothing is sent. */
const KEY_VALUE_UNKNOWN = 'the sidecar does not know a placeholder it put in a masked key';
/** The error texts this mod writes, which hold no value: the only ones shown. */
const OWN_REASONS: ReadonlySet<string> = new Set([
  NO_TOKEN,
  NOT_LOOPBACK,
  UNREACHABLE,
  NOT_JSON,
  NOT_SIDECAR,
  NOT_STARTED,
  NO_POLICY,
  RESULT_SHAPE_MISMATCH,
  KEY_VALUE_UNKNOWN,
]);
/** SidecarError's text, the one with a variable part. */
const SIDECAR_STATUS = /^nullpii sidecar answered \d{3}$/;
/** The other variable texts this mod writes: a start-up phase line, or a
 * give-up line that names the phase. */
function ownLine(text: string): boolean {
  return (
    PHASE_LINE.test(text) ||
    EXITED_LINE.test(text) ||
    WARMUP_FAILED_LINE.test(text) ||
    NOT_READY_LINE.test(text)
  );
}
/** The band's line while a sidecar this session started comes up: which
 * phase it is in, with the bytes of the model download when it reports
 * them. Every word is the mod's own. */
function phaseLine(): string {
  if (phase === 'downloading' && download !== undefined) {
    const whole = download.total !== undefined ? ` / ${mb(download.total)}` : '';
    const file = SAFE_FILE_NAME.test(download.file) ? `, ${download.file}` : '';
    return `${STARTING_PREFIX} (${PHASE_WORDS.downloading} · ${mb(download.received)}${whole} MB${file})`;
  }
  return `${STARTING_PREFIX} (${PHASE_WORDS[phase ?? 'installing']})`;
}
/** `bytes` as whole megabytes, for the band (`640 / 1,160`). */
function mb(bytes: number): string {
  return Math.round(bytes / 1e6).toLocaleString('en-US');
}
const TIMEOUT_KIND = 'timeout';
/** The refusal for a shell call that holds placeholders: no shell command
 * gets a real value (SECURITY.md). Names the placeholders, never values. */
function shellDenied(kept: readonly string[]): string {
  return `nullpii puts no real value into a shell command (${kept.join(', ')}): the value came from data you could not read, so a command could run it. Work with that data through Grep, Read, Edit or Write, which get real values back, or ask the user to run the command themselves.`;
}
const THROW_KIND = 'throw';
// What Claude reads when the mod refuses a call: fixed text, never the
// failure's own, which can quote real values. The reason is the user's.
const CALL_NOT_RUN =
  'nullpii could not prepare this tool call through its sidecar, so it was not run. The user sees why above the prompt and in /pii.';
const RESULT_WITHHELD =
  "nullpii could not mask this tool's result, so it was withheld. The user sees why above the prompt and in /pii.";
const CONTEXT_WITHHELD =
  "nullpii withheld this tool's result: a hook attached text for Claude that holds personal data, and that text cannot be masked.";
/** The refusal when the user did not send a tool result's masked object
 * keys in clear: the tool ran, and its result does not reach Claude. */
const KEYS_WITHHELD =
  "nullpii withheld this tool's result: it named personal data in an object key, and the user did not send that in clear. Ask them to allow it (the mod asks), or read the result another way.";
/** The refusal when the user did not send in clear the values a call to a
 * tool outside the policy's `restoreTools` holds (`clearDestination`), or
 * no one could answer: the call is not run. It names no way around the question: a policy that lists the tool
 * in `restoreTools` would send every value with no question at all. */
const HELD_NOT_SENT =
  'nullpii did not run this call: it holds placeholders for real values, and the user did not agree to send those values to this tool, or no one could answer (claude -p). Ask the user how to go on, or do the task without those values.';
/** The permission mode in which Claude Code refuses a tool call whose
 * arguments a hook changed after the model wrote them (#97). */
const AUTO_MODE = 'auto';
/** How Claude and the user are told to go on from a call refused in auto
 * mode: only a mode where the person approves the call lets it run. */
const LEAVE_AUTO_MODE = 'leave auto mode (shift+tab cycles the permission modes in the terminal)';
/** The refusal, in auto mode, of a call to a tool in `restoreTools` that
 * holds placeholders the session knows: put back, the values would change
 * the call, which Claude Code then refuses. */
const AUTO_MODE_NOT_RESTORED = `nullpii did not run this call: it holds placeholders that nullpii puts back as the real values on this machine, and in auto mode Claude Code refuses a call whose arguments a hook changed, so it cannot run with those values. Do not retry it while auto mode is on. Tell the user that this call needs the real values, and that to run it they can ${LEAVE_AUTO_MODE} and ask you to try again; or do the task without those values.`;
/** The refusal, in auto mode, of a call to a tool outside `restoreTools`
 * that holds placeholders the session knows: the user is not asked, since
 * neither Send once nor Allow all could take effect there. Like
 * `HELD_NOT_SENT`, it names no way around the question. */
const AUTO_MODE_NOT_SENT = `nullpii did not run this call: it holds placeholders for real values, and in auto mode nullpii cannot send those values to this tool (Claude Code refuses a call whose arguments a hook changed), so the user was not asked. Do not retry it while auto mode is on. Tell the user that to be asked about sending those values they can ${LEAVE_AUTO_MODE} and ask you to try again; or do the task without those values.`;
/** The refusal when a call that writes a file would still hold
 * placeholders the sidecar can no longer put back, and the user did not let
 * it write them as text, or no one could answer (claude -p). */
const STALE_NOT_WRITTEN =
  'nullpii did not run this call: it would write placeholders whose real values are no longer available (they come from an earlier session, or from a nullpii session that expired or restarted, and nullpii keeps no value on disk), so the file would hold the placeholder text instead of the data. Ask the user for those values and use what they give you; never invent them. If the placeholder text itself belongs in the file, say so to the user: nullpii asks them to confirm.';
const POLICY_DENIED =
  'nullpii refused this call: with the real values put back it would change the nullpii masking policy file, which the user was not asked about. Ask the user to make that change themselves.';
const POLICY_ASK =
  'This call may change the nullpii masking policy (what gets masked, and which tools get real values back). Allow it only if you asked for that change.';
/** The refusal for the mod's own dialog when putting the question failed:
 * the asking code reports it (and never fails open over it), and nothing
 * else is blocked, since no value was masked or restored for the dialog. */
const DIALOG_FAILED = 'nullpii could not put its question to you.';

interface Sanitized {
  value: unknown;
  captured: number;
  capturedByLabel: Record<string, number>;
}

interface Restored {
  value: Record<string, unknown>;
  replacements: number;
  /** For a shell tool: placeholders the sidecar left masked in `command`,
   * because restoring them could change what the shell runs. */
  shellKeptMasked?: string[];
  /** For a tool outside the policy's `restoreTools`: the placeholders kept. */
  heldForTool?: number;
  /** For a tool the sidecar restores into, and a restore with no tool: the
   * placeholders it could not put back, an index its vault does not hold
   * (`unknown`) or another vault's prefix (`foreign`). */
  unknownPlaceholders?: number;
  foreignPlaceholders?: number;
}

/** Why a hook failed: what a `.catch` handler reads as `next.error`. */
interface Failure {
  readonly kind: string;
  readonly message?: string;
}
// Module scope is how a mod's hooks share data: the mods API passes no
// context object between them. `$.state` would survive a reload of the
// module, but nothing here needs to (a reloaded mod opens a new sidecar
// session), and the session secret must stay in this process's memory.

// Display-only restores, keyed by the masked text. In memory only, bounded,
// and cleared when the session ends.
const SHOWN_MAX = 256;
const shown = new Map<string, string>();

const counts = emptyCounts();
// The sidecar's origin; undefined when `sidecar_url` is not a loopback
// address, and then nothing is sent anywhere.
let sidecarUrl: string | undefined;
let token: string | undefined;
// The Claude Code session id, and the sidecar key in use: the id, or the
// id with a suffix once the mod has had to start a new sidecar session.
let sessionBase = '';
let sessionKey = '';
// The secret the sidecar handed out for `sessionKey`: without it the
// bearer token alone (which commands may inherit) reads nothing.
let sessionSecret: string | undefined;
// The policy the sidecar runs with, as this session made or accepted it:
// read when the session opens, replaced by /pii and by the user's answer
// about a change made elsewhere.
let policy: Policy | undefined;
// Why the mod is blocking, shown above the prompt; undefined while healthy.
let problem: string | undefined = NO_TOKEN;
// The most recent mod-written failure, retained after a later recovery for /pii doctor.
let lastFailure: string | undefined;
// The sidecar this session started, until it answers: `running`,
// `opening` once its status said ready and the session is being opened
// (prompts then wait for that session and its policy, masked, as after the
// start), or `exited` once its process ended first.
let started: 'running' | 'opening' | 'exited' | undefined;
// The start-up phase of a sidecar this session started: undefined once
// its model is ready, or when the mod started none. While it is set
// nothing is sent (fail closed), and the band shows the phase.
let phase: StartupPhase | undefined;
// The file downloading and its bytes so far, while `phase` is
// `downloading`, as the sidecar's status reports them.
let download:
  | { readonly file: string; readonly received: number; readonly total?: number }
  | undefined;
// The session (re)opening in flight, which every hook that needs one awaits.
let opening: Promise<void> | undefined;
// Whether the user paused masking for this session: everything they send
// then reaches Claude unmasked, until they turn it on again or the session
// ends. This session's state alone, in memory: never the policy file, and
// a paused session whose sidecar is not up still sends nothing (fail
// closed, through `problem`).
let paused = false;
// Whether the user allowed every value to go out in clear for the rest of
// the session (the dialog's Allow all): nothing is asked again, and each
// value that goes out still shows in a toast and counts in /pii. This
// session's state alone, in memory, like `paused`.
let allowAll = false;
// The end of the last question about sending values in clear: they are put
// one at a time, so calls that run side by side never stack dialogs, and an
// Allow all answers the calls that were waiting behind it.
let clearQuestions: Promise<void> = Promise.resolve();
// Whether the user let placeholders the sidecar can no longer put back be
// written into files as text for the rest of the session (the dialog's
// "Write as text for the session"). A flag of its own, apart from Allow
// all: it lets placeholder text into a file and sends no value anywhere.
// This session's state alone, in memory, like `allowAll`.
let staleAsText = false;
// Whether this session showed its one notice about placeholders that can
// no longer be put back.
let staleNoticed = false;
// What to do with a prompt sent while the sidecar this session started is
// still coming up (the `while_starting` option): ask the person, always
// wait, or always send it unprotected.
let whileStarting: 'ask' | 'block' | 'pass' = 'ask';
// Whether this window starts a sidecar when none answers (the `autostart`
// option, "Start the sidecar"): at session start, and again mid-session.
let autostartOn = true;
// A session opened on a sidecar since this window last began a start: only
// then does a sidecar that stops answering get started again mid-session.
// A start that gave up is not tried again at every prompt (each would run
// npx once more); the band says why, until the next session.
let restartable = false;
// The start running now began mid-session, because the sidecar in use was
// lost (`restartIfGone`): the session was masked until then, so prompts,
// tool calls and tool results wait for the new sidecar under every
// `while_starting`, and nothing goes out unmasked.
let midSessionStart = false;
// Counts the starts this module has begun: a start-up dialog answered after
// its start ended (and another began) speaks for nothing in the new one.
let startCount = 0;
// Why a start that began mid-session gave up, until a session opens again:
// a later call that finds no sidecar keeps this reason on the band.
let restartGaveUp: string | undefined;
// The person said to send unprotected until this start-up is ready: the
// answer holds for this start only.
let startPass = false;
// This start follows the mod stopping an older sidecar that was masking:
// the session would have been masked from its first prompt, so `pass` waits
// like `block`, without asking (under `ask` the person is still asked).
// Set only by this window's own replacement: a window that finds the
// address free or the old sidecar closing because another window replaced
// it does not know what that one was.
let startReplacedOne = false;
// Counts the sessions this module has opened: a dialog the person answers
// after its session ended belongs to that session, and must not pause or
// arm anything in the next one.
let sessionGeneration = 0;
// The review of a policy changed elsewhere, which every call the sidecar
// refused for it awaits.
let reviewing: Promise<void> | undefined;
// The questions the mod is putting to the user, while it waits for the
// answers: the dialogs whose tool calls this mod's tool.call hook leaves
// alone. An answer comes back to the mod, and masking it would lose it (the
// result names the question, which shows the real value being asked about)
// or wait on the same policy review.
const ownQuestions = new Set<string>();
// The permission mode each loop runs in, as Claude Code last reported it
// to the classic hook events (`permission_mode`, `notePermissionMode`),
// keyed by the subagent's id (`MAIN_LOOP` for the main loop). Neither
// `tool.call` nor `classic.PreToolUse` carries the mode, so a mode changed
// mid-turn is seen at the next such event. A fact of the process, not of a
// session: kept across /clear. Bounded, and a subagent's entry goes when it
// stops.
const permissionModes = new Map<string, string>();

class SidecarError extends Error {
  constructor(readonly status: number) {
    super(`nullpii sidecar answered ${status}`);
  }
}

/** Send one request to the sidecar's route `path`, with the session
 * secret when one is given, and the policy version `version` (by default
 * the one this session accepted). Nothing is sent, the token included,
 * unless the sidecar's address is a loopback one and the process there
 * has just proved it holds the token: another process could have taken
 * the port since the last request (the gateway stopped, or restarted). */
async function request(
  $,
  method: string,
  path: string,
  body?: unknown,
  secret?: string,
  version: string | undefined = policy?.version,
): Promise<unknown> {
  if (sidecarUrl === undefined) throw new Error(NOT_LOOPBACK);
  if (token === undefined) throw new Error(NO_TOKEN);
  await checkSidecar($, sidecarUrl, token);
  // A JSON content type with no body is a 400, so PUT and DELETE send neither.
  const json = body === undefined ? {} : JSON_TYPE;
  const owner = secret === undefined ? {} : { [SESSION_SECRET_HEADER]: secret };
  const seen = version === undefined ? {} : { [POLICY_VERSION_HEADER]: version };
  const res = await fetchSidecar($, sidecarUrl + path, {
    method,
    headers: { authorization: `Bearer ${token}`, ...json, ...owner, ...seen },
    ...(body !== undefined && { body: JSON.stringify(body) }),
  });
  if (!res.ok) throw new SidecarError(res.status);
  return parseAnswer(res.text);
}

/** Ask the process at `origin` to sign a fresh nonce with the token,
 * which is not sent: only the sidecar holding the same token answers the
 * expected proof. */
async function checkSidecar($, origin: string, secretToken: string): Promise<void> {
  const nonce = challengeNonce();
  const res = await fetchSidecar($, origin + CHALLENGE_PATH, {
    method: 'POST',
    headers: JSON_TYPE,
    body: JSON.stringify({ nonce }),
  });
  const answer = res.ok ? (parseAnswer(res.text) as { proof?: unknown }) : {};
  const proof = typeof answer.proof === 'string' ? answer.proof : '';
  if (!sameText(proof, await expectedProof(secretToken, nonce))) throw new Error(NOT_SIDECAR);
}

/** `$.http.fetch`, failing with the mod's own text: the host's can carry
 * what another hook on the request answered. Its kind goes to the debug log. */
async function fetchSidecar(
  $,
  url: string,
  init: Record<string, unknown>,
): Promise<{ ok: boolean; status: number; text: string }> {
  try {
    return await $.http.fetch(url, init);
  } catch (err) {
    $.ui.log(`nullpii: sidecar request failed (${errorName(err)})`, { to: 'debug' });
    throw new Error(UNREACHABLE);
  }
}

/** A sidecar answer as JSON. A parse error quotes the text it read, which
 * can hold real values, so it is replaced by the mod's own. */
function parseAnswer(text: string): unknown {
  if (text === '') return {};
  try {
    return JSON.parse(text);
  } catch {
    throw new Error(NOT_JSON);
  }
}

function errorName(err: unknown): string {
  return err instanceof Error ? err.name : typeof err;
}

function isStatus(err: unknown, status: number): boolean {
  return err instanceof SidecarError && err.status === status;
}

/** Call this session's sidecar route `path` (`/sanitize`, `/restore`),
 * always under a policy version this session accepted. A call the sidecar
 * refused because the policy changed is made again once the user has
 * settled the change. */
async function sidecar($, method: string, path: string, body?: unknown): Promise<unknown> {
  if (policy === undefined) await reviewPolicy($);
  const call = () =>
    request($, method, SESSIONS_PATH + encodeURIComponent(sessionKey) + path, body, sessionSecret);
  try {
    return await call();
  } catch (err) {
    if (!isStatus(err, POLICY_CHANGED)) throw err;
    await reviewPolicy($);
    return call();
  }
}

/** Read the policy the sidecar runs with and settle it with the user,
 * once for every call the sidecar refused meanwhile. The band is drawn
 * while the change is waiting for the person (`bandShown`), and put away
 * once it is settled. */
function reviewPolicy($): Promise<void> {
  if (reviewing !== undefined) return reviewing;
  reviewing = (async () => {
    const status = (await request($, 'GET', STATUS_PATH)) as { policy?: Policy };
    await settlePolicy($, status.policy);
  })().finally(() => {
    reviewing = undefined;
    redraw($);
  });
  redraw($);
  return reviewing;
}

/**
 * Take `now`, the policy the sidecar runs with, as this session's. A
 * change since the policy this session made or accepted (another
 * session's /pii, a hand edit and a restart, a command holding the sidecar
 * token) is put to the user: kept on their word, else the previous policy
 * is put back, which is also what happens when no one can answer. Until
 * then the sidecar refuses this session's calls, so nothing is masked or
 * restored under a policy the user has not seen.
 */
async function settlePolicy($, now: Policy | undefined): Promise<void> {
  if (now?.version === undefined) throw new Error(NO_POLICY);
  // At a session's first look, the policy the mod accepted last time.
  const before = policy ?? ((await $.store.get(ACCEPTED_POLICY_KEY)) as Policy | undefined);
  if (before === undefined || before.version === now.version) {
    await accept($, now);
    return;
  }
  const since = policy === undefined ? 'since your last session' : "outside this session's /pii";
  const less = policyLoosening(before, now);
  const warning = less.length > 0 ? ` This change masks less: ${less.join('; ')}.` : '';
  const question = `The nullpii masking policy was changed ${since}: ${describePolicyChange(before, now)}.${warning} Keep the change?`;
  let answer = REVERT_POLICY;
  try {
    // Putting the policy back comes first, so a quick confirm keeps it.
    answer = await askUser($, question, [REVERT_POLICY, KEEP_POLICY]);
  } catch (err) {
    $.ui.log(`nullpii: no answer about a policy change (${errorName(err)}); putting it back`, {
      to: 'debug',
    });
  }
  if (answer === KEEP_POLICY) {
    await accept($, now);
    return;
  }
  await accept($, await putPolicy($, before.config, now.version));
  $.ui.toast('nullpii put back the masking policy you had accepted');
}

/** Make `accepted` this session's policy, and remember it for the next. */
async function accept($, accepted: Policy): Promise<void> {
  policy = accepted;
  await $.store.set(ACCEPTED_POLICY_KEY, accepted);
}

/** PUT the session `key`, presenting `secret` when there is one; resolves
 * with the secret that now holds it: a new one when the sidecar created
 * the session, else the one presented. */
async function putSession($, key: string, secret: string | undefined): Promise<string | undefined> {
  const path = SESSIONS_PATH + encodeURIComponent(key);
  const opened = (await request($, 'PUT', path, undefined, secret)) as { secret?: string };
  return opened.secret ?? secret;
}

/** Open this mod's sidecar session, or keep it alive, once for every hook
 * that asks while it runs: hooks that each found the session gone (a
 * sidecar restart, its idle TTL) would otherwise each open it, and one
 * would move to a new key while the others still used the old one. */
function openSession($): Promise<void> {
  opening ??= openSessionOnce($).finally(() => {
    opening = undefined;
  });
  return opening;
}

/** A live session under the key whose secret this module no longer has
 * (it was reloaded) cannot be taken over, so a new one opens under a new
 * key: placeholders from before stay masked, as after a sidecar restart.
 * The key and its secret change together, once the sidecar holds both. */
async function openSessionOnce($): Promise<void> {
  let key = sessionKey;
  let secret: string | undefined;
  try {
    secret = await putSession($, key, sessionSecret);
  } catch (err) {
    if (!(err instanceof SidecarError) || err.status !== SESSION_EXISTS) throw err;
    const now = await $.clock.now();
    key = `${sessionBase}.${Math.floor(now).toString(KEY_SUFFIX_RADIX)}`;
    secret = await putSession($, key, undefined);
  }
  sessionKey = key;
  sessionSecret = secret;
  restartable = true;
  restartGaveUp = undefined;
  await reviewPolicy($);
  problem = undefined;
  // A band drawn before the session opened (a hot reload draws it at once,
  // from the module's starting state) would keep showing that state.
  redraw($);
}

/** Mask every string in `value`. A session the sidecar dropped (restart or
 * idle TTL) is opened again: nothing restores into it, but masking works.
 * While a sidecar this session started comes up, nothing is sent at all:
 * the call fails closed with the band's phase line. */
async function sanitize($, value: unknown): Promise<Sanitized> {
  await untilRestarted($);
  if (phase !== undefined) throw new Error(phaseLine());
  return withRestart($, async () => {
    try {
      return (await sidecar($, 'POST', '/sanitize', { value })) as Sanitized;
    } catch (err) {
      if (!(err instanceof SidecarError) || err.status !== SESSION_NOT_FOUND) throw err;
      await openSession($);
      return (await sidecar($, 'POST', '/sanitize', { value })) as Sanitized;
    }
  });
}

/** Run the session call `call`. When it fails because the sidecar in use
 * was lost, and a restart begins (`restartIfGone`) or another call began
 * one already, wait for the new sidecar and run it once more; otherwise
 * fail as it did. */
async function withRestart<T>($, call: () => Promise<T>): Promise<T> {
  try {
    return await call();
  } catch (err) {
    const begun = restartIfGone($, err);
    if (!begun && !(midSessionStart && sidecarLost(err))) throw err;
    await untilRestarted($);
    return call();
  }
}

/** Whether `err` says the sidecar in use is gone: nothing answers at the
 * address, or the one there is closing. */
function sidecarLost(err: unknown): boolean {
  return (err instanceof Error && err.message === UNREACHABLE) || isStatus(err, SIDECAR_CLOSING);
}

/**
 * A session call failed. When no sidecar answers at the address (it was
 * stopped, crashed, or replaced by another window), or the one there is
 * closing, and this window may start one (`autostart`), start the pinned
 * sidecar as at session start and say so. A start already running is not
 * begun twice, and one that gave up is not begun again until a session
 * has opened (`restartable`).
 */
function restartIfGone($, err: unknown): boolean {
  const closing = isStatus(err, SIDECAR_CLOSING);
  if (!sidecarLost(err) || !restartable || started !== undefined || !autostartOn) return false;
  if (sidecarUrl === undefined || token === undefined) return false;
  $.ui.log('nullpii: no sidecar answers mid-session: starting the pinned one', { to: 'debug' });
  beginStart($, sidecarUrl, token, closing);
  midSessionStart = true;
  // A choice to send unprotected belonged to an earlier start.
  startPass = false;
  redraw($);
  return true;
}

/** While a start that began mid-session runs, wait for it to end, under
 * every `while_starting`: the session was masked until the sidecar was
 * lost, so nothing goes out unmasked now. A start that gave up, or did not
 * end by the start's deadline, fails the call with the band's reason. */
async function untilRestarted($): Promise<void> {
  if (!midSessionStart) return;
  const deadline = (await $.clock.now()) + STARTUP_WAIT_MS;
  while (midSessionStart && started !== undefined && (await $.clock.now()) < deadline) {
    await $.clock.sleep(HOLD_POLL_MS);
  }
  if (started !== undefined || problem !== undefined) throw new Error(problem ?? NOT_STARTED);
}

/** Start the pinned sidecar for this session, and wait for it in the
 * background: the band shows each phase of the start as it goes through it
 * (the packages installing, the model downloading, its bytes once the
 * sidecar answers its status, the model loading), and nothing is sent
 * masked until it is ready. `closing`: the sidecar at the address answered
 * `sidecar_closing`, so it may still hold the address for a while. */
function beginStart($, origin: string, secretToken: string, closing: boolean): void {
  startCount += 1;
  restartable = false;
  started = 'running';
  startSidecar($, origin, secretToken);
  phase = 'installing';
  download = undefined;
  problem = phaseLine();
  redraw($);
  void waitForSidecar($, closing).catch((err) => blocked($, 'sidecar start', failureOf(err)));
}

async function masked($, value: unknown): Promise<unknown> {
  const r = await sanitize($, value);
  addMasked(counts, r.captured, r.capturedByLabel);
  redraw($);
  return r.value;
}

/** A caught error as a Failure, as a `.catch` handler would read it. */
function failureOf(err: unknown): Failure {
  return { kind: THROW_KIND, message: err instanceof Error ? err.message : undefined };
}

/** The text shown for a failure: the mod's own error texts as written, any
 * other replaced, since it can quote personal data. */
function shownReason(failure: Failure): string {
  const { message } = failure;
  if (message === undefined) return failure.kind === TIMEOUT_KIND ? TIMED_OUT : HIDDEN_REASON;
  return OWN_REASONS.has(message) || SIDECAR_STATUS.test(message) || ownLine(message)
    ? message
    : HIDDEN_REASON;
}

/** Turn the band red with why `event` failed, and log the same to the
 * debug log, with only the length of a text that is not shown. */
function blocked($, event: string, failure: Failure): string {
  // While the sidecar this session started comes up, say which phase it is
  // in, not that no sidecar runs (which would send the user off to start a
  // second one).
  // A restart that gave up: a call that finds no sidecar since keeps its
  // reason, which says what to do, on the band.
  const unreachable = failure.message === UNREACHABLE;
  const reason =
    started === 'running' && unreachable
      ? phaseLine()
      : unreachable && restartGaveUp !== undefined
        ? restartGaveUp
        : shownReason(failure);
  problem = reason;
  lastFailure = reason;
  const withheld =
    reason === HIDDEN_REASON && failure.message !== undefined
      ? ` (${failure.message.length} characters withheld)`
      : '';
  $.ui.log(`nullpii: ${event} failed (${failure.kind}): ${reason}${withheld}`, { to: 'debug' });
  redraw($);
  return reason;
}

/**
 * Start nullpii-gateway, with its sidecar, for this session's life: the
 * token and the address go to it through its environment, and it is
 * stopped with the session (or the mod). Its output, request counts
 * only, is drained and not shown.
 */
function startSidecar($, origin: string, secretToken: string): void {
  const address = new URL(origin);
  const child = $.process.spawn({
    argv: GATEWAY_ARGV,
    cwd: GATEWAY_CWD,
    env: {
      NULLPII_SIDECAR_TOKEN: secretToken,
      NULLPII_HOST: address.hostname.replace(/^\[|\]$/g, ''),
      NULLPII_PORT: address.port === '' ? DEFAULT_SIDECAR_PORT : address.port,
      // A sidecar the mod started is one the mod may stop again, for a
      // newer release: no other gateway offers that route.
      NULLPII_SIDECAR_SHUTDOWN: 'on',
    },
  });
  void (async () => {
    try {
      for await (const _piece of child) {
        // Drained: the gateway logs counts, and the mod shows its own state.
      }
      $.ui.log('nullpii: the nullpii-gateway this session started has exited', { to: 'debug' });
    } catch (err) {
      $.ui.log(`nullpii: nullpii-gateway did not start (${errorName(err)})`, { to: 'debug' });
    }
    if (started === 'running' || started === 'opening') started = 'exited';
  })();
}

/** One step of the sidecar's own start-up, as its status reports it (the
 * `startup` field, nullpii-gateway 0.5.1 and later): a model file downloading, the
 * model loading, or the model ready. */
interface StartupReport {
  readonly phase?: unknown;
  readonly file?: unknown;
  readonly received?: unknown;
  readonly total?: unknown;
  readonly while?: unknown;
}

/** The give-up lines, which name the phase the start was in when it ended
 * (or, for a failed warmup, the phase the sidecar says failed). */
function exitedLine(): string {
  return `the nullpii-gateway this session started exited while ${PHASE_WORDS[phase ?? 'installing']}: run its npx command (README, Set up) in a terminal to see why`;
}
function warmupFailedLine(while_: 'downloading' | 'loading'): string {
  return `the nullpii-gateway this session started failed while ${PHASE_WORDS[while_]}: run its npx command (README, Set up) in a terminal to see why`;
}
function notReadyLine(): string {
  return `the nullpii-gateway this session started did not get the model ready in time (still ${PHASE_WORDS[phase ?? 'installing']})`;
}

/** A sidecar this session started did not come up: the band says why
 * (`message`), and later prompts take the normal path again — masking
 * works once some gateway answers, and until one does, fail closed. */
function gaveUp($, message: string): void {
  if (midSessionStart) restartGaveUp = message;
  endStart();
  problem = message;
  lastFailure = message;
  $.ui.log(`nullpii: the sidecar this session started did not come up: ${message}`, {
    to: 'debug',
  });
  redraw($);
}

/** The start this session waited for is over, whichever way it went: no
 * phase is left to fail calls with. */
function endStart(): void {
  midSessionStart = false;
  started = undefined;
  phase = undefined;
  download = undefined;
  startReplacedOne = false;
}

/** Wait for the sidecar this session started to be ready: its status says
 * which phase it is in (the model download's bytes among them), the band
 * shows each one, and the session opens once the model is ready. A
 * gateway with no `startup` field (0.5) counts as ready. Gives up after
 * `STARTUP_WAIT_MS`, or at once when the process exits or the warmup
 * fails, saying which phase it was in. `closingAtStart`: the session start
 * that began this wait was refused with `sidecar_closing`, so an older
 * sidecar on its way out held the address when the pinned one was spawned. */
async function waitForSidecar($, closingAtStart: boolean): Promise<void> {
  const deadline = (await $.clock.now()) + STARTUP_WAIT_MS;
  // An older sidecar on its way out answered `sidecar_closing` (at the
  // session start, or while this start waited): it held the address, so the
  // one this session started may have exited for want of it, and is started
  // once more when it is free.
  let heldByClosing = closingAtStart;
  let startedAgain = false;
  while ((await $.clock.now()) < deadline) {
    await $.clock.sleep(STARTUP_POLL_MS);
    let status: unknown;
    try {
      status = await request($, 'GET', STATUS_PATH);
    } catch (err) {
      if (!(err instanceof Error) || err.message !== UNREACHABLE) {
        // The status request itself failed: show why, and take the normal
        // path again.
        const reason = blocked($, 'sidecar start', failureOf(err));
        gaveUp($, reason);
        return;
      }
      // Nothing answers yet: npx is still installing the packages. The
      // process being gone already (no package found, port taken) ends
      // the wait at once, as before — unless the port was taken by the
      // older sidecar that has just let go of it: then start it again, once.
      if (started === 'exited' && heldByClosing && !startedAgain && sidecarUrl && token) {
        startedAgain = true;
        started = 'running';
        $.ui.log(
          'nullpii: the older sidecar let go of the address: starting the pinned one again',
          {
            to: 'debug',
          },
        );
        startSidecar($, sidecarUrl, token);
        continue;
      }
      if (started === 'exited') {
        gaveUp($, exitedLine());
        return;
      }
      continue;
    }
    const startup = (status as { startup?: StartupReport | null }).startup;
    // A `startup` that is not an object (null, a number) is no report the
    // mod understands: keep polling rather than throw out of the loop or
    // call the sidecar ready.
    if (startup !== undefined && (typeof startup !== 'object' || startup === null)) continue;
    // No field: an old gateway, already ready once it answers; `ready`:
    // the model is loaded. Either way the session opens as before.
    if (startup === undefined || startup.phase === 'ready') {
      // The start is over while the session opens: a prompt sent meanwhile
      // (a policy change the person is asked about can take a while) waits
      // for that session and its policy, and goes masked, never unprotected.
      // A process that has exited already stays `exited`: a `sidecar_closing`
      // answer below then starts it again once the address is free.
      const shown = { phase, download };
      if (started === 'running') started = 'opening';
      phase = undefined;
      download = undefined;
      try {
        await openSession($);
      } catch (err) {
        // The sidecar that answered is the old one on its way out: it
        // refuses a session while it closes, so keep waiting for the one
        // this session started (unless its process has exited meanwhile).
        if (isStatus(err, SIDECAR_CLOSING)) {
          if (started === 'opening') started = 'running';
          ({ phase, download } = shown);
          problem = phaseLine();
          redraw($);
          heldByClosing = true;
          continue;
        }
        // Any other refusal ends the start: the caller shows it, and the
        // next call opens the session the normal way.
        endStart();
        throw err;
      }
      endStart();
      problem = undefined;
      startPass = false;
      redraw($);
      return;
    }
    if (startup.phase === 'failed') {
      gaveUp($, warmupFailedLine(startup.while === 'loading' ? 'loading' : 'downloading'));
      return;
    }
    if (startup.phase === 'downloading') {
      phase = 'downloading';
      download = {
        file: typeof startup.file === 'string' ? startup.file : '',
        received: typeof startup.received === 'number' ? startup.received : 0,
        ...(typeof startup.total === 'number' && { total: startup.total }),
      };
    } else if (startup.phase === 'loading') {
      phase = 'loading';
      download = undefined;
    } else {
      // A phase a newer gateway reports and this mod does not know: keep
      // the last one shown; the deadline still ends the wait.
      continue;
    }
    problem = phaseLine();
    redraw($);
  }
  // Nothing ever answered (`installing`, the phase the start began in), or
  // the model was not ready in time.
  gaveUp($, phase === 'installing' || phase === undefined ? NOT_STARTED : notReadyLine());
}

/** What one look at the sidecar address finds while an older sidecar
 * stops: `free` when nothing answers any more; else whether the failure is
 * one waiting does not change (`lastingFailure`), and the reason, in the
 * mod's own words, when the look failed. */
interface AddressLook {
  readonly free: boolean;
  readonly lasting: boolean;
  readonly reason?: string;
}

/** The look at the sidecar address when it still answers. */
const ADDRESS_HELD: AddressLook = { free: false, lasting: false };

/** The look at the sidecar address when its status request failed with `err`. */
function failedLook(err: unknown): AddressLook {
  if (err instanceof Error && err.message === UNREACHABLE) return { free: true, lasting: false };
  return { free: false, lasting: lastingFailure(err), reason: shownReason(failureOf(err)) };
}

/** A failure at the sidecar address that waiting does not change: the
 * process there cannot prove it holds the token (another program took the
 * address, or a sidecar with another token), or it refuses the token. */
function lastingFailure(err: unknown): boolean {
  return (err instanceof Error && err.message === NOT_SIDECAR) || isStatus(err, UNAUTHORIZED);
}

/**
 * Wait, up to `SHUTDOWN_WAIT_MS`, for the older sidecar asked to stop to
 * let go of the address. A lasting failure (`lastingFailure`) seen on
 * `LASTING_LOOKS` looks in a row ends the wait early: the session start
 * that follows meets it too and says why on the band. Each new reason goes
 * to the debug log once, in the mod's own words, never the token.
 */
async function waitForAddress($): Promise<void> {
  const deadline = (await $.clock.now()) + SHUTDOWN_WAIT_MS;
  let logged: string | undefined;
  let lastingInRow = 0;
  while ((await $.clock.now()) < deadline) {
    const look = await request($, 'GET', STATUS_PATH).then(() => ADDRESS_HELD, failedLook);
    if (look.free) return;
    if (look.reason !== undefined && look.reason !== logged) {
      logged = look.reason;
      $.ui.log(`nullpii: the sidecar address is not free: ${logged}`, { to: 'debug' });
    }
    lastingInRow = look.lasting ? lastingInRow + 1 : 0;
    if (lastingInRow >= LASTING_LOOKS) {
      $.ui.log(WAIT_ENDED_LASTING, { to: 'debug' });
      return;
    }
    await $.clock.sleep(SHUTDOWN_POLL_MS);
  }
  $.ui.log('nullpii: the older sidecar did not stop in time', { to: 'debug' });
}

/**
 * Stop a sidecar from an older release than the one this mod pins, so the
 * session start that follows finds the address free and starts the pinned
 * one. Only a sidecar that can be stopped (it reports `shutdown`), holds no
 * session and is not still bringing its model up goes; the sidecar itself
 * also refuses before any session has opened on it, for the window that
 * started it. A window whose sidecar goes this way starts the pinned one at
 * its next prompt (`restartIfGone`). Any other sidecar is left running and
 * the doctor reports the older release.
 */
async function replaceOlderSidecar($, autostart: boolean): Promise<void> {
  // The mod would not start the pinned one afterwards: nothing to make room for.
  if (!autostart) return;
  let self: ReturnType<typeof readSidecarSelf>;
  try {
    self = readSidecarSelf(await request($, 'GET', STATUS_PATH));
  } catch (err) {
    // Nothing answers (or not the sidecar): the start that follows says so.
    $.ui.log(`nullpii: no sidecar to replace: ${shownReason(failureOf(err))}`, { to: 'debug' });
    return;
  }
  const stale = olderRelease(self.gatewayVersion, GATEWAY_RELEASE);
  if (!stale || !self.shutdown || self.sessions !== 0) return;
  // Its model still coming up: the window that started it waits for it.
  if (self.startupPhase !== undefined && !SETTLED_PHASES.has(self.startupPhase)) return;
  try {
    await request($, 'POST', SHUTDOWN_PATH);
  } catch (err) {
    $.ui.log(`nullpii: older sidecar not stopped: ${shownReason(failureOf(err))}`, { to: 'debug' });
    return;
  }
  startReplacedOne = true;
  await waitForAddress($);
}

/** Send the policy file contents `config` to the sidecar, which writes
 * and applies it unless the policy is no longer at `version`; resolves to
 * the policy now in effect. */
async function putPolicy(
  $,
  config: Readonly<Record<string, unknown>>,
  version: string | undefined = policy?.version,
): Promise<Policy> {
  const answer = (await request($, 'PUT', POLICY_PATH, { config }, undefined, version)) as {
    policy: Policy;
  };
  return answer.policy;
}

/** Apply `change` to this session's policy and send it. A policy changed
 * meanwhile is settled with the user first, and `change` applied to the
 * policy that comes out of it, so no other change is silently undone. */
async function changePolicy(
  $,
  change: (config: Readonly<Record<string, unknown>>) => Record<string, unknown>,
): Promise<Policy> {
  const current = policy;
  if (current === undefined) throw new Error(UNREACHABLE);
  try {
    await accept($, await putPolicy($, change(current.config)));
  } catch (err) {
    if (!isStatus(err, POLICY_CHANGED)) throw err;
    await reviewPolicy($);
    const settled = policy as Policy | undefined;
    if (settled === undefined) throw err;
    await accept($, await putPolicy($, change(settled.config)));
  }
  return policy as Policy;
}

/**
 * The masked prompt `text`, after asking the user about the values of the
 * categories whose mode is `ask`: masked as they are, sent readable, or
 * sent readable with those categories left readable from now on. A dialog
 * that is dismissed, or that no one can answer (`claude -p`), keeps them
 * masked. The values are shown on this machine only.
 */
async function confirmed($, text: string): Promise<string> {
  const asked = placeholdersToAsk(text, policy?.categories);
  if (asked.length === 0) return text;
  const restored = (await sidecar($, 'POST', '/restore', {
    value: asked.map((a) => a.placeholder),
  })) as { value: string[] };
  const values = restored.value;
  const listed = asked.map((a, i) => `${shortName(a.category)} "${preview(values[i] ?? '')}"`);
  const categories = [...new Set(asked.map((a) => a.category))];
  let answer: string;
  try {
    answer = await askUser($, `nullpii would mask ${listed.join(', ')} in your prompt. Mask?`, [
      ASK_MASK,
      ASK_READABLE,
      ASK_ALWAYS_READABLE,
    ]);
  } catch (err) {
    $.ui.log(`nullpii: no answer to the mask dialog (${errorName(err)}); kept masked`, {
      to: 'debug',
    });
    return text;
  }
  if (answer !== ASK_READABLE && answer !== ASK_ALWAYS_READABLE) return text;
  if (answer === ASK_ALWAYS_READABLE && policy !== undefined) {
    const command = { kind: 'set', mode: 'off', categories } as const;
    await changePolicy($, (config) => applyPiiCommand(config, command));
  }
  return asked.reduce(
    (out, a, i) => out.split(a.placeholder).join(values[i] ?? a.placeholder),
    text,
  );
}

/** Put `question` to the user in the mod's own dialog, which the mod's
 * tool.call hook then leaves alone (`isOwnQuestion`). A multi-select
 * answer comes back with its labels joined with commas. */
async function askUser(
  $,
  question: string,
  options: readonly string[],
  multiSelect = false,
): Promise<string> {
  ownQuestions.add(question);
  const dialog = multiSelect
    ? { header: DIALOG_HEADER, options, multiSelect: true }
    : { header: DIALOG_HEADER, options };
  try {
    return await $.ui.ask(question, dialog);
  } finally {
    ownQuestions.delete(question);
  }
}

/** The short form of a value, as the mod's own question and its toasts
 * show it (`shortForm`): the whole value while it is short, else its
 * first and last characters with an ellipsis between. */
function shortForm(value: string): string {
  if (value.length <= SHORT_WHOLE) return value;
  return `${value.slice(0, SHORT_HEAD)}${ELLIPSIS}${value.slice(-SHORT_TAIL)}`;
}

/** One value in the mod's own question, as it lists each: the value's
 * category and its short form. */
function listedValue(category: string, value: string): string {
  return `${shortName(category)} "${shortForm(value)}"`;
}

/** Run `task` once every earlier question about sending values in clear
 * is over. Its own outcome, failure included, goes to the caller; the next
 * question waits for it either way. */
function afterOtherClearQuestions<T>(task: () => Promise<T>): Promise<T> {
  const run = clearQuestions.then(task);
  clearQuestions = run.then(
    () => undefined,
    () => undefined,
  );
  return run;
}

/** Whether values may go out in clear: yes under Allow all, else the user's
 * answer to `question`, put after any question still open. Send once says
 * yes this time; Allow all says yes for the rest of the session in which it
 * was asked. Block, and no answer at all (`$.ui.ask` rejects when the dialog
 * is dismissed, and in a `claude -p` run), keep the values masked. */
function allowedInClear($, question: () => string): Promise<boolean> {
  return afterOtherClearQuestions(async () => {
    // An Allow all given while this call waited answers it too.
    if (allowAll) return true;
    const generation = sessionGeneration;
    let answer: string;
    try {
      answer = await askUser($, question(), [BLOCK, SEND_ONCE, ALLOW_ALL]);
    } catch (err) {
      $.ui.log(`nullpii: no answer about sending in clear (${errorName(err)}); kept masked`, {
        to: 'debug',
      });
      return false;
    }
    // An answer given after its session ended speaks for nothing now.
    if (generation !== sessionGeneration) return false;
    if (answer === ALLOW_ALL) allowAll = true;
    return answer === SEND_ONCE || answer === ALLOW_ALL;
  });
}

/** One value the user agreed to send in clear, with where it goes (`to`,
 * as the toast names it), the tool the count goes under, and its
 * category. The value itself is for the question alone: no toast, count
 * or log line carries it. */
interface ClearValue {
  readonly tool: string;
  readonly to: string;
  readonly category: string;
  readonly value: string;
}

/** How the release toast joins its parts. */
const RELEASE_JOIN = ', ';

/**
 * Toast and count the values in `values`, which the mod released in clear
 * to a call or to Claude on the user's word: one toast per destination,
 * naming it and each category with its count, never a value or a short
 * form of one (Claude Code writes a toast's text to its debug log, and can
 * draw it on a remote surface). `/pii` counts by tool and category; the
 * debug log keeps the number. Called once nothing the mod can see refuses
 * the call any more: it was handed on and no refusal came back from below,
 * or the result is on its way to Claude. Whether Claude Code then ran the
 * call (its own permission prompt can still decline it) the mod cannot
 * know, so what it records is the release, not the run.
 */
function recordSent($, values: readonly ClearValue[]): void {
  const byDestination = new Map<string, Map<string, number>>();
  for (const one of values) {
    addSent(counts, one.tool, one.category);
    const categories = byDestination.get(one.to) ?? new Map<string, number>();
    categories.set(one.category, (categories.get(one.category) ?? 0) + 1);
    byDestination.set(one.to, categories);
  }
  for (const [to, categories] of byDestination) {
    const listed = [...categories].map(([category, n]) => `${shortName(category)} ${n}`);
    $.ui.toast(`nullpii released in clear to ${to} on your word: ${listed.join(RELEASE_JOIN)}`);
  }
  if (values.length > 0) $.ui.log(`nullpii: ${values.length} released in clear`, { to: 'debug' });
}

/** What the question says a value reaches, per destination of the tool
 * (`clearDestination`): only what the mod knows. It has no hook on what a
 * tool hands on inside Claude Code, nor on Claude Code's requests to the
 * model, so it claims no masking there. */
const DESTINATION_WORDS: Readonly<Record<ClearDestination, string>> = {
  model:
    'Claude Code runs this tool through a Claude model, so sent in clear the real values reach that model (and for WebFetch, the site its URL names).',
  mcp: 'Sent in clear, the real values go to the MCP server that runs this tool and can leave this machine through it.',
  internal:
    'Sent in clear, the real values go to this Claude Code tool. nullpii masks what it returns, but has no hook on what it hands on inside Claude Code (a subagent prompt for Agent or Task, a message for SendMessage), so they can reach a Claude model unmasked. A subagent then holds them as plain text, not placeholders, and can pass them to any tool, a shell command included, with no further question.',
  unknown:
    'Sent in clear, the real values go to this tool. nullpii does not know where it sends them: it masks what the tool returns, nothing else.',
};

/** What the key question says follows from sending keys in clear. */
const KEYS_IN_CLEAR_WORDS =
  'Claude then reads them as plain text, not placeholders, and can copy them into any later call, a shell command included, with no further question; the values under the keys stay masked.';

/** The user's word on the object keys the sidecar masked in one tool
 * result, before they go to Claude in clear — asked first, unless Allow
 * all already answered for the rest of the session. A key can hold several
 * values (`John <john@acme.io>`), and one key can come back many times in a
 * result: the question lists, and the caller toasts and counts, each value
 * once, by the placeholder that stands for it, with its own category and
 * short form. `undefined` when the keys were not sent. Throws when the
 * sidecar does not know a placeholder it just put in a key. */
async function sentMaskedKeys(
  $,
  tool: string,
  keys: readonly MaskedKey[],
): Promise<readonly ClearValue[] | undefined> {
  // Per key, only the placeholders the sidecar put in: a placeholder text
  // the tool wrote in its own key passes through, and sends nothing.
  const added = new Set(keys.flatMap((one) => addedPlaceholders(one.key, one.masked)));
  const found = placeholderCategories(keys.map((one) => one.masked).join(' ')).filter((one) =>
    added.has(one.placeholder),
  );
  const known = await knownValues($, found);
  const values = found.map(({ placeholder, category }) => {
    const value = known.get(placeholder);
    if (value === undefined) throw new Error(KEY_VALUE_UNKNOWN);
    return { tool, to: `Claude (a key of a ${tool} result)`, category, value };
  });
  const question = () => {
    const listed = values.map((one) => listedValue(one.category, one.value));
    return `nullpii masked personal data in object keys of this ${tool} result: ${listed.join(', ')}. Send those keys in clear? ${KEYS_IN_CLEAR_WORDS}`;
  };
  return (await allowedInClear($, question)) ? values : undefined;
}

/** A call to a tool outside `restoreTools`, with the values the user sent. */
interface SentCall {
  /** The arguments to run with, and how many placeholders were replaced. */
  readonly restored: Restored;
  /** The values the question listed, to toast and count once the call ran. */
  readonly values: readonly ClearValue[];
}

/** The real value behind each placeholder in `found` that the sidecar
 * knows, keyed by the placeholder. A sidecar lost mid-session is started
 * again and waited for first (`withRestart`, `untilRestarted`); the new one
 * knows none of the placeholders from before, so none is asked about and
 * the call runs as written. */
async function knownValues(
  $,
  found: readonly { readonly placeholder: string }[],
): Promise<Map<string, string>> {
  const restored = (await withRestart($, () =>
    sidecar($, 'POST', '/restore', { value: found.map((one) => one.placeholder) }),
  )) as { value: unknown[] };
  const known = new Map<string, string>();
  found.forEach((one, at) => {
    const value = restored.value[at];
    if (typeof value === 'string' && value !== one.placeholder) known.set(one.placeholder, value);
  });
  return known;
}

/**
 * The arguments of a call to a tool outside the policy's `restoreTools`,
 * with real values back on the user's word: asked first, unless Allow all
 * already answered. `undefined` when the user did not send them: the call
 * is denied. Only a value the sidecar knows when the question is put is
 * asked about, and exactly those values are put back, here, in the
 * arguments: a placeholder that pointed at nothing then stays as written,
 * even if the vault mints it while the dialog is open. When the sidecar
 * knows none (an earlier session's placeholder, or one typed by hand),
 * `held`, the sidecar's answer for the tool, stands and the call runs as
 * written. `found` are the placeholders in `args`, and `known` the values
 * the sidecar knows of them (`knownValues`), looked up once by the caller.
 */
async function sentHeld(
  $,
  tool: string,
  destination: ClearDestination,
  args: Readonly<Record<string, unknown>>,
  held: Restored,
  found: readonly FoundPlaceholder[],
  known: ReadonlyMap<string, string>,
): Promise<SentCall | undefined> {
  if (known.size === 0) return { restored: held, values: [] };
  const values = found.flatMap(({ placeholder, category }) => {
    const value = known.get(placeholder);
    return value === undefined ? [] : [{ tool, to: `the ${tool} call`, category, value }];
  });
  const question = () => {
    const listed = values.map((one) => listedValue(one.category, one.value));
    return `nullpii kept real values out of this ${tool} call: ${listed.join(', ')}. ${DESTINATION_WORDS[destination]} Send them in clear?`;
  };
  if (!(await allowedInClear($, question))) return undefined;
  const put = substitutePlaceholders(args, known);
  return {
    restored: { value: put.value as Record<string, unknown>, replacements: put.replacements },
    values,
  };
}

/** A placeholder found in a text, with the category it names. */
type FoundPlaceholder = { readonly placeholder: string; readonly category: string };

/** The answers to the question about a call that would write placeholders
 * the sidecar can no longer put back into a file. Block comes first, so a
 * quick confirm writes nothing. */
const WRITE_AS_TEXT = 'Write as text';
const WRITE_AS_TEXT_ALL = 'Write as text for the session';
/** How that question joins its counts by category. */
const STALE_JOIN = ', ';

/** What the mod learnt of the placeholders in one tool call: the values
 * the sidecar knows, keyed by placeholder; the placeholders it can no
 * longer put back (`unknown`); and those of them the call would write into
 * a file or name it by (`written`, `writtenText`). */
interface CallLookup {
  readonly known: ReadonlyMap<string, string>;
  readonly unknown: readonly FoundPlaceholder[];
  readonly written: readonly FoundPlaceholder[];
}

const NOTHING_LOOKED_UP: CallLookup = { known: new Map(), unknown: [], written: [] };

/**
 * Look up, once, which of the placeholders `found` in a call to `tool`
 * (its arguments `args`) the sidecar knows. Only the placeholders Claude
 * wrote are looked at, never the text the restore put back, so a real
 * value shaped like a placeholder is a value, not a stale placeholder.
 */
async function lookUpCall(
  $,
  tool: string,
  args: Readonly<Record<string, unknown>>,
  found: readonly FoundPlaceholder[],
): Promise<CallLookup> {
  const known = await knownValues($, found);
  const unknown = found.filter((one) => !known.has(one.placeholder));
  const text = writtenText(tool, args);
  const written = text === undefined ? [] : unknown.filter((one) => text.includes(one.placeholder));
  return { known, unknown, written };
}

/** `n placeholder(s)`, as the mod's texts count them. */
function placeholderCount(n: number): string {
  return `${n} placeholder${n === 1 ? '' : 's'}`;
}

/** The question about a call that would write placeholders the sidecar can
 * no longer put back: how many, by category, never a value (the mod has
 * none) nor a placeholder. */
function staleQuestion(tool: string, stale: readonly FoundPlaceholder[]): string {
  const byCategory = new Map<string, number>();
  for (const one of stale) {
    const name = shortName(one.category);
    byCategory.set(name, (byCategory.get(name) ?? 0) + 1);
  }
  const listed = [...byCategory].map(([name, n]) => `${name} ${n}`).join(STALE_JOIN);
  return `nullpii cannot put back ${placeholderCount(stale.length)} in this ${tool} call (${listed}): their real values are no longer available (from an earlier session, or from a sidecar session that expired or restarted; nullpii keeps no value on disk). Written, the file holds the placeholder text, not your data. Write them into the file as text?`;
}

/**
 * Whether a call to `tool` may write `stale`, placeholders the sidecar can
 * no longer put back, into a file as placeholder text: yes once the user
 * said so for the session, else their answer, put after any question still
 * open. Block, and no answer at all (a dismissed dialog, `claude -p`), say
 * no. An answer given after its session ended speaks for nothing. The
 * session answer belongs to the Claude Code session, not to the sidecar,
 * as Allow all does: a mid-session restart only makes more placeholders
 * stale, and the answer lets placeholder text into a file, never a value
 * anywhere, so it holds across one.
 */
function allowedAsText($, tool: string, stale: readonly FoundPlaceholder[]): Promise<boolean> {
  return afterOtherClearQuestions(async () => {
    if (staleAsText) return true;
    const generation = sessionGeneration;
    let answer: string;
    try {
      answer = await askUser($, staleQuestion(tool, stale), [
        BLOCK,
        WRITE_AS_TEXT,
        WRITE_AS_TEXT_ALL,
      ]);
    } catch (err) {
      $.ui.log(
        `nullpii: no answer about placeholders it cannot put back (${errorName(err)}); call refused`,
        { to: 'debug' },
      );
      return false;
    }
    if (generation !== sessionGeneration) return false;
    if (answer === WRITE_AS_TEXT_ALL) staleAsText = true;
    return answer === WRITE_AS_TEXT || answer === WRITE_AS_TEXT_ALL;
  });
}

/** Whether a call to `tool` that would write `written`, placeholders the
 * sidecar can no longer put back, may run (`allowedAsText`); a refusal is
 * counted. A call that writes none goes on with no question. */
async function staleWriteAllowed(
  $,
  tool: string,
  written: readonly FoundPlaceholder[],
): Promise<boolean> {
  if (written.length === 0) return true;
  if (await allowedAsText($, tool, written)) return true;
  counts.staleRefused += written.length;
  return false;
}

/** Count and toast the placeholders a file-writing call wrote as text on
 * the user's word, once the call was handed on. Counts only. */
function recordWrittenAsText($, tool: string, n: number): void {
  if (n === 0) return;
  counts.staleWritten += n;
  $.ui.toast(`nullpii wrote ${placeholderCount(n)} as text with ${tool}, on your word`);
}

/**
 * Show, once a session, how many placeholders the conversation holds that
 * the sidecar can no longer put back, the first time the mod meets one
 * (`seen`, in a tool call or in a reply drawn on screen). A resume could be
 * read from the classic `SessionStart` hook (`source: 'resume'`), but a
 * sidecar restart or an expired sidecar session raises no event, so the
 * first one met is the one signal that covers all three. A toast, and a
 * transcript line that is not sent to the model. Counts only. A lookup that fails leaves the notice
 * to the next placeholder met, and fails the hook.
 */
async function noticeStale($, seen: readonly string[]): Promise<void> {
  if (seen.length === 0 || staleNoticed) return;
  staleNoticed = true;
  let count: number;
  try {
    count = await staleInConversation($, seen);
  } catch (err) {
    staleNoticed = false;
    throw err;
  }
  const text = `nullpii: ${placeholderCount(count)} from before (an earlier session, or a sidecar session that expired or restarted) can no longer be put back: nullpii keeps no value on disk. A call that would write one into a file asks you first.`;
  $.ui.toast(text);
  $.ui.log(text);
}

/** How many distinct placeholders the conversation so far and `seen` hold
 * that the sidecar does not know. */
async function staleInConversation($, seen: readonly string[]): Promise<number> {
  const messages = await $.session.messages();
  const found = placeholderCategories(JSON.stringify(messages) ?? '');
  const known = await knownValues($, found);
  const stale = new Set(seen);
  for (const one of found) if (!known.has(one.placeholder)) stale.add(one.placeholder);
  return stale.size;
}

/** How the legend of Claude's own question (`showLegend`) writes one
 * placeholder and the value it stands for. */
const LEGEND_PREFIX = "nullpii, for Claude's question: ";
const LEGEND_JOIN = ' · ';

/**
 * Show the user, under the dialog of Claude's own question (`$.ui.notice`:
 * drawn for the open call only, never added to the conversation, and given
 * to Claude Code's debug log as its length at most), which real value each
 * placeholder in it stands for: the question runs with the placeholders
 * Claude wrote (`runsWithPlaceholders`), which the user could not read
 * otherwise. Values are shown whole, as the mod draws them in Claude's
 * replies on screen; nothing is logged. A placeholder the session does not
 * know is left out; with none known, nothing is shown.
 */
async function showLegend($, toolUseId: unknown, args: Readonly<Record<string, unknown>>) {
  if (typeof toolUseId !== 'string') return;
  const found = placeholderCategories(JSON.stringify(args) ?? '');
  const known = await knownValues($, found);
  if (known.size === 0) return;
  const lines = [...known].map(([placeholder, value]) => `${placeholder} = ${value}`);
  $.ui.notice(toolUseId, LEGEND_PREFIX + lines.join(LEGEND_JOIN));
}

/** The key of the main loop in `permissionModes`; a subagent's is its id. */
const MAIN_LOOP = '';
/** The most loops whose mode is kept: past it, the oldest subagent's goes. */
const MODES_MAX = 64;

/** Note the permission mode a classic hook event `e` reports, under its
 * loop (`agent_id`, absent on the main loop); a subagent that stopped is
 * forgotten. */
function notePermissionMode(e: Readonly<Record<string, unknown>>): void {
  const loop = typeof e.agent_id === 'string' ? e.agent_id : MAIN_LOOP;
  if (e.hook_event_name === 'SubagentStop' && loop !== MAIN_LOOP) {
    permissionModes.delete(loop);
    return;
  }
  if (typeof e.permission_mode !== 'string') return;
  // Set anew, so the oldest entry is the one least recently reported.
  permissionModes.delete(loop);
  permissionModes.set(loop, e.permission_mode);
  if (permissionModes.size <= MODES_MAX) return;
  for (const key of permissionModes.keys()) {
    if (key === MAIN_LOOP) continue;
    permissionModes.delete(key);
    return;
  }
}

/** The hook on each classic event that reports the permission mode: it
 * notes the mode and changes nothing. */
async function noteMode($, e, next) {
  notePermissionMode(e);
  return next(e);
}

/** Whether the loop a tool call runs in (`agentId`, absent on the main
 * loop) is in auto mode, as Claude Code last reported it: a subagent the
 * mod has no mode for runs in its parent's, as Claude Code's do unless
 * their definition sets one. Unknown (no classic event yet) is not auto. */
function inAutoMode(agentId: unknown): boolean {
  const own = typeof agentId === 'string' ? permissionModes.get(agentId) : undefined;
  return (own ?? permissionModes.get(MAIN_LOOP)) === AUTO_MODE;
}

/** Refuse, in auto mode, a call the mod would have to rewrite to put real
 * values in (`sending`: to a tool outside `restoreTools`, which would have
 * asked first), before any question: Claude Code would refuse the
 * rewritten call whatever the user answered (#97). Counted, toasted and
 * logged with the tool's name alone, never a value. */
function refusedInAutoMode($, tool: string, sending: boolean): { deny: string } {
  counts.autoModeRefused += 1;
  const what = sending ? 'send real values to it' : 'put real values back into it';
  $.ui.toast(
    `nullpii did not run a ${tool} call: in auto mode it cannot ${what}. To run it, ${LEAVE_AUTO_MODE}.`,
  );
  $.ui.log('nullpii: a call that needs real values refused in auto mode', { to: 'debug' });
  return { deny: sending ? AUTO_MODE_NOT_SENT : AUTO_MODE_NOT_RESTORED };
}

/**
 * `next(call)`, then `handed` (the values the user released in clear with
 * it toasted and counted, and the restored and held counts), once the call
 * has been handed on: the policy-file guard ran before, and a `deny` from
 * below (another hook) records nothing. A refusal Claude Code itself makes
 * after that (its own permission prompt declined, auto mode) comes back as
 * an error result like any failed call, and the mod does not read Claude
 * Code's error texts: the call was handed on either way, which is what is
 * recorded. A call that throws below was handed on too, so it is recorded
 * before the error goes on: a release is never left uncounted.
 */
async function ranCall(
  next: (call: Readonly<Record<string, unknown>>) => Promise<Record<string, unknown>>,
  call: Readonly<Record<string, unknown>>,
  handed: () => void,
): Promise<Record<string, unknown>> {
  let out: Record<string, unknown>;
  try {
    out = await next(call);
  } catch (err) {
    handed();
    throw err;
  }
  if (out.deny === undefined) handed();
  return out;
}

/** The result of one tool call, masked for Claude, and the keys sent in
 * clear with it (to toast and count as it goes). */
interface CleanResult {
  readonly result: unknown;
  readonly sent: readonly ClearValue[];
}

/**
 * The result of one tool call, masked for Claude. For a tool outside the
 * policy's `restoreTools` (`asksAboutResultKeys`), with its original object
 * keys where the user sent them in clear: the sidecar masks a key that
 * holds personal data (a key carries a value of its own), which can make
 * Claude Code reject the result against the tool's own schema. `undefined`
 * when the user did not send the keys: the result is withheld. A tool in
 * `restoreTools`, and `AskUserQuestion`, get their result to Claude masked,
 * keys included, with no question. Keys pair against the
 * result as the sidecar was sent it (`asSent`): a field JSON drops or
 * transforms (`undefined`, a `Date`) is not a fault of the sidecar.
 */
async function maskedResult($, tool: string, original: unknown): Promise<CleanResult | undefined> {
  const clean = await sanitize($, original);
  addMasked(counts, clean.captured, clean.capturedByLabel);
  redraw($);
  if (!asksAboutResultKeys(tool, policy?.restoreTools)) return { result: clean.value, sent: [] };
  const sentForm = asSent(original);
  const keys = maskedKeys(sentForm, clean.value);
  if (keys.length === 0) return { result: clean.value, sent: [] };
  const sent = await sentMaskedKeys($, tool, keys);
  if (sent === undefined) return undefined;
  return { result: unmaskKeys(sentForm, clean.value), sent };
}

/** What blocks the mod, in a few words: the texts the mod writes for a block
 * and the words that stand for them under the prompt and in the band. */
const CAUSES: readonly CauseWords[] = [
  { matches: (r) => r === NO_TOKEN, words: 'no sidecar token' },
  { matches: (r) => r === NOT_LOOPBACK, words: 'the sidecar URL is not local' },
  { matches: (r) => r === UNREACHABLE, words: 'the sidecar does not answer' },
  { matches: (r) => r === NOT_SIDECAR, words: 'another program holds the sidecar address' },
  { matches: (r) => r === TIMED_OUT, words: 'the sidecar is too slow' },
  { matches: (r) => r === NOT_JSON, words: 'the sidecar sent a bad answer' },
  {
    matches: (r) =>
      r === NOT_STARTED ||
      EXITED_LINE.test(r) ||
      WARMUP_FAILED_LINE.test(r) ||
      NOT_READY_LINE.test(r),
    words: 'the sidecar did not start',
  },
];
const CAUSE_FALLBACK = 'something is wrong';
/** The line pinned under the prompt, always there: the state in a few
 * characters, with a padlock glyph so it reads without colour (a status
 * line is text alone, and has none). Claude Code writes its own warning
 * sign and `nullpii:` in front of the line, so the name is never repeated
 * here. The band above the prompt, drawn only when the person has
 * something to know or do, has the same state in full. */
const STATUS_ON = '🔒';
const STATUS_PAUSED = '🔓 paused';
const STATUS_STARTING = '⏳ starting';
const STATUS_NOT_PROTECTED = '⚠ not protected yet';
const STATUS_BLOCKING = '⚠ blocking';
/** What separates the state from what it has to say. */
const STATUS_PARTS = ' · ';

/** The state in a few characters. Nothing goes out at all while the mod
 * blocks, so a fault comes before the state that says what would go out:
 * a paused nullpii whose sidecar is down sends nothing, as the band's own
 * line says. */
function statusLine(): string {
  if (problem !== undefined && !startShown()) {
    return `${STATUS_BLOCKING}${STATUS_PARTS}${blockedWords()}`;
  }
  if (startShown()) {
    const state = startPass ? STATUS_NOT_PROTECTED : STATUS_STARTING;
    return `${state}${STATUS_PARTS}${phaseText()}`;
  }
  if (paused) return STATUS_PAUSED;
  return `${STATUS_ON} ${counts.masked}`;
}

/** The start-up phase of a sidecar this session started, in a few words,
 * with the model download's progress when the sidecar reports a size to go
 * by: `downloading the model 54%`. */
function phaseText(): string {
  const part = phase === 'downloading' ? downloadPart() : undefined;
  if (part === undefined) return PHASE_WORDS[phase ?? 'installing'];
  return `${PHASE_WORDS.downloading} ${progressBar(part, STATUS_BAR_CELLS)} ${part}%`;
}

/** How far the model download has come, in whole percent (0 to 100), or
 * undefined when the sidecar reports no size to go by. */
function downloadPart(): number | undefined {
  if (download?.total === undefined || download.total <= 0) return undefined;
  const part = Math.round((download.received / download.total) * PERCENT);
  return Math.max(0, Math.min(PERCENT, part));
}

/** What blocks the mod, in a few words, for the line under the prompt and
 * the band; the full reason is in `/pii`, `/pii doctor` and the dropped
 * prompt. */
function blockedWords(): string {
  return causeIn(CAUSES, problem ?? '', CAUSE_FALLBACK);
}

/** Draw the band again and pin the status line, after any change of state. */
function redraw($): void {
  $.ui.invalidate('ui.render');
  $.ui.status(statusLine());
}

/** Whether the sidecar this session started is still coming up. */
function starting(): boolean {
  return started === 'running' && problem?.startsWith(STARTING_PREFIX) === true;
}

/** Whether a start is shown as under way: `starting`, and also while its
 * session opens on the ready sidecar, or while it waits for another
 * sidecar to let go of the address (its own child exited). Nothing is
 * blocked for a fault then, so the band and the line say starting. */
function startShown(): boolean {
  return started !== undefined && problem?.startsWith(STARTING_PREFIX) === true;
}

/** Whether the band above the prompt has anything to say: it is drawn only
 * when the person has something to know or do (nullpii starting, a prompt
 * sent unprotected while it starts, masking paused, a policy change being
 * settled, or the mod blocking). While nullpii is on and nothing needs
 * saying, the mod draws nothing there and the line under the prompt
 * carries the state alone. */
function bandShown(): boolean {
  return paused || problem !== undefined || reviewing !== undefined;
}

/** Whether what is sent goes to Claude as it is: masking paused with the
 * sidecar up, or the person chose to send unprotected while it starts. */
function bypassing(): boolean {
  return (paused && problem === undefined) || (startPass && starting());
}

/** The band's line: the state in the mod's own words, with what to do when
 * something is wrong. While the person sends unprotected through a
 * start-up, it says so and keeps the phase. */
function bandText(): string {
  if (startShown() && problem !== undefined) {
    return `${startPass ? 'not protected yet' : 'starting'} · ${bandPhase()}`;
  }
  if (problem !== undefined) return `blocking · ${blockedWords()} · run /pii doctor`;
  if (paused) return 'paused · everything you send reaches Claude unmasked';
  return formatBand(counts, undefined, false);
}

/** The start-up phase for the band: the model download with a bar, the
 * percent and the megabytes, or the phase in words. */
function bandPhase(): string {
  const part = phase === 'downloading' ? downloadPart() : undefined;
  if (phase !== 'downloading' || download === undefined) return PHASE_WORDS[phase ?? 'installing'];
  const bar = part === undefined ? '' : ` ${progressBar(part, BAND_BAR_CELLS)} ${part}%`;
  const whole = download.total !== undefined ? ` / ${mb(download.total)}` : '';
  return `${PHASE_WORDS.downloading}${bar} · ${mb(download.received)}${whole} MB`;
}

/** The band's colour: red for a pause or a fault, amber while nullpii
 * starts (progress, not a fault), green when it is on. */
function bandColor(): 'red' | 'yellow' | 'green' {
  if (paused) return 'red';
  if (startShown()) return 'yellow';
  return problem !== undefined ? 'red' : 'green';
}

/** The padlock for the current state, as its `open` and tone: closed teal
 * when on, open amber while starting, open red while paused, closed grey
 * when broken. */
function padlockLook(): [boolean, PadlockTone] {
  if (paused) return [true, 'red'];
  if (startShown()) return [true, 'amber'];
  return problem !== undefined ? [false, 'grey'] : [false, 'teal'];
}

/** The answers of the dialog put to the person who sends a prompt while
 * nullpii is still starting. */
const WAIT_FOR_NULLPII = 'Wait for nullpii (the prompt is sent masked when it is ready)';
const SEND_UNPROTECTED = 'Send it now, unprotected';
const SEND_UNPROTECTED_UNTIL_READY = 'Send now, and do not ask again until nullpii is ready';
const STARTING_QUESTION =
  'nullpii is still starting, so this prompt would not be protected: what you send reaches Claude as you typed it. Wait for nullpii, or send it now?';

/** How long a prompt is held for a sidecar still coming up, and how often
 * the hold looks: past it the prompt goes back to the person, as before. */
const HOLD_MAX_MS = 5 * 60 * 1000;
const HOLD_POLL_MS = 1_000;

/** Hold the prompt while the sidecar this session started comes up. True
 * once it is ready, so the prompt goes on to be masked and sent; false when
 * the start gave up or took longer than `HOLD_MAX_MS`. */
async function holdUntilReady($): Promise<boolean> {
  const deadline = (await $.clock.now()) + HOLD_MAX_MS;
  while (starting() && (await $.clock.now()) < deadline) await $.clock.sleep(HOLD_POLL_MS);
  return !starting() && problem === undefined;
}

/** Whether a prompt the person typed goes out unprotected while nullpii
 * starts: their answer to the dialog, or the `while_starting` option. A
 * dialog dismissed, or one no one can answer (`claude -p`), waits. */
async function sendUnprotectedWhileStarting($): Promise<boolean> {
  if (!starting()) return false;
  // A start that began mid-session: the session was masked until then, so
  // every prompt waits for it, whatever `while_starting` says.
  if (midSessionStart) return false;
  if (startPass) return true;
  if (whileStarting === 'block') return false;
  // The mod stopped a sidecar that was masking to make this start: `pass`
  // would send unprotected what that one would have masked, so it waits.
  if (whileStarting === 'pass' && startReplacedOne) return false;
  if (whileStarting === 'pass') {
    startPass = true;
    redraw($);
    return true;
  }
  const generation = sessionGeneration;
  const askedIn = startCount;
  let answer: string;
  try {
    answer = await askUser($, STARTING_QUESTION, [
      WAIT_FOR_NULLPII,
      SEND_UNPROTECTED,
      SEND_UNPROTECTED_UNTIL_READY,
    ]);
  } catch (err) {
    $.ui.log(`nullpii: no answer to the start-up dialog (${errorName(err)}); waits`, {
      to: 'debug',
    });
    return false;
  }
  // The answer is for the start it was asked in: after the session ended,
  // nullpii came up, or another start began (a mid-session restart always
  // waits), it arms nothing and sends nothing unprotected.
  if (generation !== sessionGeneration || askedIn !== startCount || !starting()) return false;
  if (answer === SEND_UNPROTECTED_UNTIL_READY) {
    startPass = true;
    redraw($);
  }
  return answer === SEND_UNPROTECTED || answer === SEND_UNPROTECTED_UNTIL_READY;
}

/** The origins a pause may come from: the person's own typed command, at
 * the prompt (the engine's stamp for their gesture) or through their Remote
 * Control client. Everything else — the model or a hook issuing the command
 * in their name, an SDK run, an MCP relay, one the engine could not attest —
 * is not the person's, and a pause from it is refused. */
const PERSON_ORIGINS: ReadonlySet<string> = new Set(['composer', 'bridge']);

/** Turn masking off for this session, once the person has said so in the
 * mod's own dialog: a dialog dismissed, or one no one can answer (`claude
 * -p`), keeps masking on. A paused session whose sidecar is not up still
 * sends nothing (fail closed, through `problem`). */
async function pauseMasking($): Promise<boolean> {
  const generation = sessionGeneration;
  let answer: string;
  try {
    // Keeping it comes first, so a quick confirm keeps masking on.
    answer = await askUser($, PAUSE_QUESTION, [KEEP_MASKING, PAUSE_MASKING]);
  } catch (err) {
    $.ui.log(`nullpii: no answer to the pause dialog (${errorName(err)}); kept masked`, {
      to: 'debug',
    });
    return false;
  }
  if (answer !== PAUSE_MASKING || generation !== sessionGeneration) return false;
  paused = true;
  redraw($);
  return true;
}

/** Turn masking back on for this session. */
function resumeMasking($): void {
  paused = false;
  redraw($);
}

/** Whether `call` is a question the mod is putting right now (its text and
 * header), and no other dialog. */
function isOwnQuestion(call: Readonly<Record<string, unknown>>): boolean {
  if (call.tool !== DIALOG_TOOL) return false;
  const questions = call.questions;
  if (!Array.isArray(questions) || questions.length !== 1) return false;
  const [only] = questions as { question?: unknown; header?: unknown }[];
  return (
    typeof only?.question === 'string' &&
    ownQuestions.has(only.question) &&
    only.header === DIALOG_HEADER
  );
}

/** `value` cut to `ASK_PREVIEW_CHARS`, for the dialog. */
function preview(value: string): string {
  return value.length > ASK_PREVIEW_CHARS ? `${value.slice(0, ASK_PREVIEW_CHARS)}…` : value;
}

/** The text with real values, for the screen only. */
async function restoredForDisplay($, text: string): Promise<string> {
  const cached = shown.get(text);
  if (cached !== undefined) return cached;
  const r = (await sidecar($, 'POST', '/restore', { value: text })) as Restored & {
    value: string;
  };
  // A resumed transcript shows first on screen: a placeholder the sidecar
  // could not put back is still in the text it drew.
  if ((r.unknownPlaceholders ?? 0) + (r.foreignPlaceholders ?? 0) > 0) {
    const left = placeholderCategories(text).filter((one) => r.value.includes(one.placeholder));
    await noticeStale(
      $,
      left.map((one) => one.placeholder),
    );
  }
  if (shown.size >= SHOWN_MAX) shown.delete(shown.keys().next().value as string);
  shown.set(text, r.value);
  return r.value;
}

/** A `/pii` run: every command but the menu itself. */
type RunnablePiiCommand = Exclude<PiiCommand, { kind: 'menu' }>;

/** One entry of the menu: the text it shows, and the command it runs. */
interface MenuEntry {
  readonly label: string;
  readonly command: PiiCommand;
}

/** The entry that runs `/pii <args>`: its text is the command's own
 * description (`PII_COMMANDS`), and the command is the one a typed
 * `/pii <args>` parses to, so both run the same code. */
function menuEntry(args: string, described = args): MenuEntry {
  return { label: piiCommandDescription(described), command: parsePiiCommand(args) };
}

/** The menu `/pii` opens with no arguments. The engine's dialog takes at
 * most four options, so the commands are grouped: the state and the
 * presets, a category, and the rest. Every entry runs what its typed
 * command runs, guards included. */
const MENU_QUESTION = 'nullpii: what do you want to do?';
const MENU_PRESETS = 'Preset: agent, secrets or all…';
const MENU_CATEGORIES = 'A category: mask, ask or allow…';
const MENU_MORE = 'More: pause, reset, help…';
const MENU_PRESET_QUESTION = 'nullpii: which preset?';
const MENU_MODE_QUESTION = 'nullpii: what should happen to a category?';
const MENU_CATEGORY_QUESTION: Readonly<Record<Mode, string>> = {
  mask: 'nullpii: which categories should be masked?',
  ask: 'nullpii: which categories should nullpii ask you about in your prompts?',
  off: 'nullpii: which categories should be left readable?',
};
const MENU_MORE_QUESTION = 'nullpii: what else?';
const MENU_MORE_NEXT = 'More commands…';
/** The entry that opens the next page of the category list. */
const MENU_CATEGORY_MORE = 'More categories…';
/** The categories one dialog lists: it takes four options, and the fourth
 * opens the next page, so a page holds `MENU_CATEGORY_PAGE` of them. */
const MENU_CATEGORY_PAGE = 3;
const MENU_DIALOG_OPTIONS = 4;

/** The menu's first page: the state, and the three groups below it. */
const MENU_TOP: readonly string[] = [
  piiCommandDescription('status'),
  MENU_PRESETS,
  MENU_CATEGORIES,
  MENU_MORE,
];
/** The presets, each entry running its own `/pii preset …`. */
const MENU_PRESET_ENTRIES: readonly MenuEntry[] = [
  menuEntry('preset agent'),
  menuEntry('preset secrets'),
  menuEntry('preset all'),
];
/** Diagnostics and session controls, split so every dialog has 2–4 options. */
const MENU_MORE_ENTRIES: readonly MenuEntry[] = [
  menuEntry('doctor'),
  menuEntry('try', 'try <text>'),
  menuEntry('pause'),
];
const MENU_REST_ENTRIES: readonly MenuEntry[] = [
  menuEntry('resume'),
  menuEntry('reset'),
  menuEntry('help'),
];
/** The three ways a category can be set. */
const MENU_MODES: readonly { readonly mode: Mode; readonly label: string }[] = [
  { mode: 'mask', label: piiCommandDescription('mask <category…>') },
  { mode: 'ask', label: piiCommandDescription('ask <category…>') },
  { mode: 'off', label: piiCommandDescription('allow <category…>') },
];

/** One question of the menu: the label the person chose, or undefined when
 * they dismissed the dialog, or no one could answer it (`claude -p`). A
 * menu answer that names nothing runs nothing. */
function askMenu(
  $,
  question: string,
  options: readonly string[],
  multiSelect = false,
): Promise<string | undefined> {
  return askUser($, question, options, multiSelect).catch((err) => {
    logDebug($, `nullpii: no answer to the menu (${errorName(err)})`);
    return undefined;
  });
}

/** One line in the debug log, which never changes what the mod does: the
 * host refuses `$.ui.log` in some contexts (a nested run), and a lost
 * debug line must not turn into a failed command. */
function logDebug($, text: string): void {
  try {
    $.ui.log(text, { to: 'debug' });
  } catch {
    // Nowhere to write the line: it is dropped, and nothing else changes.
  }
}

/** The command a menu answer names: the entry that carries its text, else
 * (the dialog's own "Other") what the person typed after `/pii`, which
 * the parser reads as the command it is. An empty "Other", or one that
 * names only blanks, names no command at all. */
function menuCommand(
  entries: readonly MenuEntry[],
  answer: string,
): RunnablePiiCommand | undefined {
  const command = entries.find((c) => c.label === answer)?.command ?? parsePiiCommand(answer);
  return command.kind === 'menu' ? undefined : command;
}

/** The category list, page by page: the last page holds what is left, from
 * `MENU_CATEGORY_PAGE` to `MENU_DIALOG_OPTIONS` of them. */
function categoryPages(): readonly (readonly string[])[] {
  const pages: string[][] = [];
  for (let at = 0; at < CATEGORY_SHORT_NAMES.length; at += MENU_CATEGORY_PAGE) {
    const left = CATEGORY_SHORT_NAMES.slice(at);
    pages.push(left.length > MENU_DIALOG_OPTIONS ? left.slice(0, MENU_CATEGORY_PAGE) : [...left]);
  }
  return pages;
}

/** The categories the person picks, page by page, or undefined when they
 * dismissed a page. A page's answer is the labels they chose, joined with
 * commas (`$.ui.ask`), `MENU_CATEGORY_MORE` among them where they asked
 * for the next page. */
async function chooseCategories($, mode: Mode): Promise<readonly string[] | undefined> {
  const pages = categoryPages();
  const chosen: string[] = [];
  for (const [index, page] of pages.entries()) {
    const more = index < pages.length - 1 ? [MENU_CATEGORY_MORE] : [];
    const answer = await askMenu($, MENU_CATEGORY_QUESTION[mode], [...page, ...more], true);
    if (answer === undefined) return undefined;
    const labels = answer.split(',').map((label) => label.trim());
    chosen.push(...labels.filter((label) => label !== '' && label !== MENU_CATEGORY_MORE));
    if (!labels.includes(MENU_CATEGORY_MORE)) break;
  }
  return chosen;
}

/** The command the person picked through the category list: the mode they
 * chose, over the categories of every page they went through. Read by the
 * same parser as a typed `/pii mask|ask|allow <category…>`, so an unknown
 * name is answered with the usage as it is there. */
async function chooseCategory($): Promise<RunnablePiiCommand | undefined> {
  const answer = await askMenu(
    $,
    MENU_MODE_QUESTION,
    MENU_MODES.map((m) => m.label),
  );
  const mode = MENU_MODES.find((m) => m.label === answer)?.mode;
  if (mode === undefined) return answer === undefined ? undefined : menuCommand([], answer);
  const categories = await chooseCategories($, mode);
  if (categories === undefined) return undefined;
  return menuCommand([], [MODE_VERBS[mode], ...categories].join(' '));
}

/** The command one page of the menu names, or undefined when the dialog
 * was dismissed. */
async function chooseEntry(
  $,
  question: string,
  entries: readonly MenuEntry[],
): Promise<RunnablePiiCommand | undefined> {
  const answer = await askMenu(
    $,
    question,
    entries.map((c) => c.label),
  );
  return answer === undefined ? undefined : menuCommand(entries, answer);
}

/** The two "more" pages, joined by a navigation entry rather than a fifth option. */
async function chooseMore($): Promise<RunnablePiiCommand | undefined> {
  const answer = await askMenu($, MENU_MORE_QUESTION, [
    ...MENU_MORE_ENTRIES.map((entry) => entry.label),
    MENU_MORE_NEXT,
  ]);
  if (answer === undefined) return undefined;
  if (answer === MENU_MORE_NEXT) {
    return chooseEntry($, MENU_MORE_QUESTION, MENU_REST_ENTRIES);
  }
  return menuCommand(MENU_MORE_ENTRIES, answer);
}

/** The menu `/pii` opens with no arguments: the command the person picked,
 * or undefined when they dismissed the dialog, or no one could answer it
 * (`claude -p`). */
async function chooseFromMenu($): Promise<RunnablePiiCommand | undefined> {
  const answer = await askMenu($, MENU_QUESTION, MENU_TOP);
  if (answer === undefined) return undefined;
  if (answer === MENU_PRESETS) return chooseEntry($, MENU_PRESET_QUESTION, MENU_PRESET_ENTRIES);
  if (answer === MENU_CATEGORIES) return chooseCategory($);
  if (answer === MENU_MORE) return chooseMore($);
  return menuCommand([menuEntry('status')], answer);
}

/** The policy as the sidecar has it now, a change made elsewhere settled
 * first; without an answer, the last one this session saw. */
async function refreshedPolicy($): Promise<void> {
  if (policy === undefined) return;
  await reviewPolicy($).catch((err) =>
    $.ui.log(`nullpii: policy not read again: ${shownReason(failureOf(err))}`, { to: 'debug' }),
  );
}

/** What `/pii` prints where the menu cannot be answered: the status, and
 * every command, as `/pii` printed the status alone before the menu. */
async function statusAndHelp($): Promise<string> {
  await refreshedPolicy($);
  return [formatReport(counts, problem, policy, paused), formatPiiHelp()].join('\n');
}

/** The mod's user-visible state, independent of whether the sidecar answers. */
function modState(): ModState {
  if (startShown() || phase !== undefined) return 'starting';
  if (problem !== undefined) return 'blocking';
  if (paused) return 'paused';
  return 'on';
}

/** Run every doctor check, including the local ones when the sidecar is down. */
async function runDoctor($): Promise<{ text: string }> {
  let status: ReturnType<typeof readDoctorStatus>;
  let sidecarReason: string | undefined;
  try {
    status = readDoctorStatus(await request($, 'GET', STATUS_PATH));
    if (status === undefined) sidecarReason = HIDDEN_REASON;
  } catch (err) {
    sidecarReason = shownReason(failureOf(err));
  }
  return {
    text: formatDoctor({
      status,
      sidecarReason,
      expectedRelease: GATEWAY_RELEASE,
      tokenSet: token !== undefined && token !== '',
      modState: modState(),
      lastFailure,
    }),
  };
}

/** Mask a sample in a random session, closing that session before returning. */
async function previewSample($, sample: string): Promise<unknown> {
  if (policy === undefined) await reviewPolicy($);
  const key = TRY_SESSION_PREFIX + challengeNonce();
  const path = SESSIONS_PATH + encodeURIComponent(key);
  let secret: string | undefined;
  try {
    secret = await putSession($, key, undefined);
    if (secret === undefined) throw new Error(HIDDEN_REASON);
    return await request($, 'POST', `${path}/sanitize`, { value: sample }, secret, policy?.version);
  } finally {
    if (secret !== undefined) {
      await request($, 'DELETE', path, undefined, secret, policy?.version);
    }
  }
}

type RewriteCommandArgs = (args: string) => Promise<void>;

/** Preview through the current policy, rewriting command persistence before
 * any output is returned. The original arguments are never passed onward. */
async function runPiiTry(
  $,
  sample: string,
  rewrite: RewriteCommandArgs | undefined,
): Promise<{ text: string }> {
  if (rewrite === undefined) return { text: TRY_USAGE };
  let args = TRY_REDACTED_ARGS;
  let text: string;
  try {
    if (sample === '') {
      args = 'try';
      text = TRY_USAGE;
    } else {
      const preview = formatPreview(await previewSample($, sample));
      if (preview === undefined) throw new Error(HIDDEN_REASON);
      args = `try ${preview.sanitized}`;
      text = ['Local preview (throwaway session closed):', preview.sanitized, preview.counts].join(
        '\n',
      );
    }
  } catch (err) {
    text = `nullpii could not preview the sample locally: ${shownReason(failureOf(err))}. The command arguments were redacted.`;
  }
  await rewrite(args);
  return { text };
}

/**
 * Run the `/pii` command `command`, typed or picked in the menu: one code
 * path, so every guard holds either way — a change that masks less is put
 * to the person, and a pause asks first and only comes from the person's
 * own run (`PERSON_ORIGINS`). `origin` is the kind the run came from.
 */
async function runPiiCommand(
  $,
  command: RunnablePiiCommand,
  origin: string,
  rewrite?: RewriteCommandArgs,
): Promise<{ text: string }> {
  if (command.kind === 'help') return { text: formatPiiHelp() };
  if (command.kind === 'error') return { text: command.message };
  if (command.kind === 'doctor') return runDoctor($);
  if (command.kind === 'try') return runPiiTry($, command.sample, rewrite);
  if (command.kind === 'status') {
    await refreshedPolicy($);
    return { text: formatReport(counts, problem, policy, paused) };
  }
  if (command.kind === 'pause' || command.kind === 'resume') {
    // Only the person's own run pauses or resumes masking: one the model,
    // a hook or another plugin issued in their name is refused, and the
    // band's toggle is the other way to pause.
    if (!PERSON_ORIGINS.has(origin)) return { text: PAUSE_REFUSED };
    if (command.kind === 'resume') {
      resumeMasking($);
      return { text: 'Masking is on.' };
    }
    return {
      text: (await pauseMasking($))
        ? 'Masking is paused: everything you send reaches Claude unmasked until you turn it on again (/pii resume, or the band toggle).'
        : 'Masking stays on.',
    };
  }
  if (policy === undefined) {
    return { text: 'nullpii: the sidecar has not answered, so the policy cannot change now.' };
  }
  try {
    const changed = await changePolicy($, (config) => applyPiiCommand(config, command));
    return { text: ['Policy changed.', ...formatPolicy(changed)].join('\n') };
  } catch (err) {
    return { text: `nullpii could not change the policy: ${shownReason(failureOf(err))}` };
  }
}

export function register(on, options) {
  // The address is known from the options before any hook runs, so a first
  // frame never reports a sidecar address that is not local.
  sidecarUrl = sidecarOrigin(optionString(options, 'sidecar_url') ?? DEFAULT_SIDECAR_URL);
  on('session.start', async ($, e, next) => {
    await $.command.register({
      name: 'pii',
      description: 'Show what nullpii masked and its policy, or change it: /pii opens a menu',
      argumentHint: '[status|doctor|try|preset|mask|ask|allow|reset|pause|resume|help]',
    });
    // The address comes from the plugin option alone: options are read from
    // user and managed settings only, while a project's settings can set
    // environment variables, so an address taken from the environment could
    // send the token and every unmasked prompt where a repository says.
    sidecarUrl = sidecarOrigin(optionString(options, 'sidecar_url') ?? DEFAULT_SIDECAR_URL);
    // The token comes from the plugin's sensitive option (secure storage,
    // not exported to commands), else from the environment. It only ever
    // goes to the loopback address above.
    token = optionString(options, 'sidecar_token') ?? (await $.env.get('NULLPII_SIDECAR_TOKEN'));
    sessionBase = await $.session.id();
    sessionKey = sessionBase;
    sessionSecret = undefined;
    lastFailure = undefined;
    // A session starts masked: a pause was the session before it's alone,
    // and so was an Allow all.
    paused = false;
    allowAll = false;
    staleAsText = false;
    staleNoticed = false;
    startPass = false;
    startReplacedOne = false;
    sessionGeneration += 1;
    restartGaveUp = undefined;
    const asked = optionString(options, 'while_starting');
    whileStarting = asked === 'block' || asked === 'pass' ? asked : 'ask';
    // The band was drawn under the old state: draw it under this one.
    redraw($);
    autostartOn = optionFlag(options, 'autostart', true);
    await replaceOlderSidecar($, autostartOn);
    try {
      await openSession($);
    } catch (err) {
      // No sidecar answers — or the one there answered `sidecar_closing`, its
      // last word before it goes — so start one for this session when
      // allowed. The band says so, and prompts wait (they are refused) until
      // it answers.
      const closing = isStatus(err, SIDECAR_CLOSING);
      const gone = (err instanceof Error && err.message === UNREACHABLE) || closing;
      if (gone && autostartOn && sidecarUrl && token) {
        beginStart($, sidecarUrl, token, closing);
        return next(e);
      }
      const reason = blocked($, 'session.start', failureOf(err));
      $.ui.toast(`nullpii is blocking prompts and tool results: ${reason}`);
    }
    return next(e);
  });

  on('session.end', async ($, e, next) => {
    shown.clear();
    try {
      await sidecar($, 'DELETE', '');
      sessionSecret = undefined;
    } catch (err) {
      // The sidecar's idle TTL drops the session anyway.
      $.ui.log(`nullpii: session not closed: ${shownReason(failureOf(err))}`, { to: 'debug' });
    }
    return next(e);
  });

  on('prompt.submit', async ($, e, next) => {
    // Masking paused for this session, with the sidecar up: the prompt goes
    // to Claude as the person typed it. A paused session whose sidecar is
    // not up still sends nothing (fail closed, below).
    if (bypassing()) return next(e);
    // Still starting: a prompt the person typed asks them (or follows the
    // option); one the engine made waits, unless the person chose to send
    // unprotected until ready, which covers everything for that start
    // (`bypassing`, above).
    if (e.isMeta !== true && (await sendUnprotectedWhileStarting($))) return next(e);
    // Not sent unprotected: it waits for the sidecar, then goes masked.
    if (e.isMeta !== true && starting()) await holdUntilReady($);
    // A sidecar lost mid-session is started again inside: the prompt waits
    // for it (`untilRestarted`), and is refused if it does not come up.
    const out = (await masked($, { text: e.text, context: e.context ?? [] })) as {
      text: string;
      context: string[];
    };
    // Only what the user typed is put to them; text the engine adds is not.
    const text = e.isMeta === true ? out.text : await confirmed($, out.text);
    return next({ ...e, text, ...(e.context !== undefined && { context: out.context }) });
  }).catch(async ($, e, next) => {
    if (next.called) return next(e);
    const reason = blocked($, 'prompt.submit', next.error);
    const fix = reason.startsWith(STARTING_PREFIX)
      ? 'Send it again once nullpii is on.'
      : 'Start nullpii-gateway with its sidecar token set (npx, or Docker: ghcr.io/lbroth/nullpii-gateway:0.5, and start Docker itself first), turn on the mod option "Start the sidecar", or disable the nullpii mod.';
    return { drop: `nullpii could not mask this prompt, so it was not sent (${reason}). ${fix}` };
  });

  // Tell Claude what the placeholders are. Without it Claude asks the user
  // for the real values, or says a file it wrote holds a placeholder.
  on('prompt.compose', async ($, e, next) => {
    const composed = await next(e);
    const section = {
      id: 'nullpii:placeholders',
      text: placeholderGuide(policy?.restoreTools),
      scope: 'session',
    } as const;
    return { sections: [...composed.sections, section] };
  });

  // Text Claude Code adds for Claude on its own: @-mentioned files, edited
  // files, memory and other reminders. Unmaskable means not sent.
  on('prompt.attachment', async ($, e, next) => {
    if (bypassing()) return next(e);
    return next({ ...e, text: String(await masked($, e.text)) });
  }).catch(async ($, e, next) => {
    blocked($, 'prompt.attachment', next.error);
    return next.called ? next(e) : { text: null };
  });

  // The first message's context: CLAUDE.md files and the user's email. A
  // rewritten CLAUDE.md block no longer matches its instruction files, so
  // that list is left out, as the event requires.
  on('prompt.context', async ($, e, next) => {
    if (paused && problem === undefined) return next(e);
    const texts = (await masked(
      $,
      e.blocks.map((b) => b.text),
    )) as string[];
    return next({ blocks: e.blocks.map((b, i) => ({ ...b, text: texts[i] })) });
  }).catch(async ($, e, next) => {
    blocked($, 'prompt.context', next.error);
    return next.called ? next(e) : { blocks: [] };
  });

  on('tool.call', async ($, e, next) => {
    if (isOwnQuestion(e)) return next(e);
    // A sidecar this session started is still coming up: nothing restores
    // and nothing is sent, so the call is refused up front.
    await untilRestarted($);
    if (phase !== undefined) return { deny: CALL_NOT_RUN };
    // Known to be blocking: reach the sidecar again before the tool runs,
    // so the call is refused up front instead of run with its result
    // withheld, and a sidecar that is back clears the block.
    if (problem !== undefined) await openSession($);
    const args = restorableArgs(e);
    let call = e;
    // What goes out with the call, counted only once it has run: the values
    // the user sent in clear, and the placeholders left in it.
    let sentInClear: readonly ClearValue[] = [];
    let heldInCall = 0;
    let restoredInCall = 0;
    // Placeholders the sidecar can no longer put back that the user let a
    // file-writing call write as text: counted and toasted once it ran.
    let writtenAsText = 0;
    if (hasPlaceholder(args)) {
      // The sidecar decides by the tool's name: nothing for a tool outside
      // the policy's `restoreTools`, and nothing for a shell tool, whose
      // placeholders it lists so the call is refused (SECURITY.md).
      const r = (await withRestart($, () =>
        sidecar($, 'POST', '/restore', { value: args, tool: e.tool }),
      )) as Restored;
      const kept = r.shellKeptMasked ?? [];
      if (kept.length > 0) return { deny: shellDenied(kept) };
      // A tool the policy does not list, any tool, Claude Code's own
      // included: the values the session knows go out in clear only on the
      // user's word (Allow all: their word for the rest of the session),
      // else the call is denied, also when no one can answer (claude -p).
      // Claude's own question to the user is the one exception: it runs as
      // Claude wrote it, and the user is shown what its placeholders stand
      // for (`runsWithPlaceholders`).
      const held = r.heldForTool ?? 0;
      const asksFirst = held > 0 && !runsWithPlaceholders(e.tool);
      if (held > 0 && !asksFirst) await showLegend($, e.tool_use_id, args);
      const destination = asksFirst ? clearDestination(e.tool) : undefined;
      // Which placeholders the sidecar knows, looked up once: for the
      // question about sending values in clear, and for the placeholders it
      // can no longer put back (from before a resume, or a sidecar session
      // that expired or restarted). The sidecar reports the latter for a
      // tool it restores into, so the lookup runs there only when it did.
      const found = placeholderCategories(JSON.stringify(args) ?? '');
      const reported = (r.unknownPlaceholders ?? 0) + (r.foreignPlaceholders ?? 0);
      const lookup =
        destination !== undefined || reported > 0
          ? await lookUpCall($, e.tool, args, found)
          : NOTHING_LOOKED_UP;
      await noticeStale(
        $,
        lookup.unknown.map((one) => one.placeholder),
      );
      // In auto mode Claude Code refuses a call whose arguments a hook
      // changed, so a call the mod would rewrite (values put back into a
      // `restoreTools` tool, or a value the session knows that the user
      // would be asked to send) cannot run, whatever anyone answers: it is
      // refused before any question, and Claude and the user are told how
      // to go on. A call that stays as written runs as before.
      const rewrites = destination === undefined ? r.replacements > 0 : lookup.known.size > 0;
      if (rewrites && inAutoMode(e.agentId)) {
        return refusedInAutoMode($, e.tool, destination !== undefined);
      }
      // A call that would write such a placeholder into a file is asked
      // about first, and refused with no one to answer. It comes before
      // the question about values in clear: a call that will not run asks
      // no one to release a value for it.
      if (!(await staleWriteAllowed($, e.tool, lookup.written))) {
        return { deny: STALE_NOT_WRITTEN };
      }
      writtenAsText = lookup.written.length;
      const asked =
        destination === undefined
          ? { restored: r, values: [] }
          : await sentHeld($, e.tool, destination, args, r, found, lookup.known);
      if (asked === undefined) return { deny: HELD_NOT_SENT };
      sentInClear = asked.values;
      // The placeholders still in the call if it runs: none the user sent.
      heldInCall = held > 0 ? held - asked.restored.replacements : 0;
      // Rewrite the call only when a placeholder was replaced: a rewritten
      // call is denied in auto mode, so untouched calls must stay as written.
      if (asked.restored.replacements > 0) {
        const restored = { ...e, ...asked.restored.value };
        // `tool.check` judged the masked call: a policy path with a masked
        // segment (`NULLPII_CONFIG=/Users/<name>/…`) shows only now.
        const cwd = await $.session.cwd();
        const file = policy?.file;
        if (
          touchesPolicyFile(e.tool, restored, file, cwd) &&
          !touchesPolicyFile(e.tool, e, file, cwd)
        ) {
          return { deny: POLICY_DENIED };
        }
        // Values the user sent in clear count as sent, not as restored into
        // a local tool: `restoreTools` alone is that path.
        restoredInCall = destination === undefined ? asked.restored.replacements : 0;
        call = restored;
      }
    }
    const out = await ranCall(next, call, () => {
      recordSent($, sentInClear);
      recordWrittenAsText($, e.tool, writtenAsText);
      counts.held += heldInCall;
      counts.restored += restoredInCall;
    });
    // Masking paused for this session, with the sidecar up: what came out
    // of the tool goes to Claude as it is. The placeholders already in the
    // conversation were still put back before it ran, and the call is still
    // refused above when it could change the policy file.
    if (bypassing()) {
      if (out.deny !== undefined) return { deny: String(out.deny) };
      if (out.isError === true) return { deny: String(out.text ?? '') };
      return { result: out.result, ...(out.context !== undefined && { context: out.context }) };
    }
    // A refusal can quote the arguments, which may now hold real values.
    if (out.deny !== undefined) return { deny: String(await masked($, out.deny)) };
    if (out.isError === true) return { deny: String(await masked($, out.text ?? '')) };
    // `context` is text a hook below attached for the model to read after
    // the result. The mods API keeps those entries whole, so they cannot
    // be masked: when one holds personal data, the result is withheld.
    if (out.context !== undefined && (await sanitize($, out.context)).captured > 0) {
      return { deny: CONTEXT_WITHHELD };
    }
    // The result masked. For a tool outside `restoreTools` (but Claude's
    // own AskUserQuestion), with its original object keys where the user
    // sent them in clear (the sidecar masks a key that holds personal
    // data), and withheld when they did not; the keys sent are toasted and
    // counted as the result goes. A new `{ result }` without `ref`: another
    // plugin's, or core's own, would make core send its own unmasked
    // messages to the model.
    const clean = await maskedResult($, e.tool, out.result);
    if (clean === undefined) return { deny: KEYS_WITHHELD };
    recordSent($, clean.sent);
    return {
      result: clean.result,
      ...(out.context !== undefined && { context: out.context }),
    };
  }).catch(async ($, e, next) => {
    // The mod's own dialog: nothing was masked or restored for it, so it
    // blocks nothing; the ask itself reports the failure to the mod.
    if (isOwnQuestion(e)) return { deny: DIALOG_FAILED };
    // Claude reads fixed text: a failure after the restore can come from
    // the tool or a hook beneath, and its text can quote the real values.
    blocked($, 'tool.call', next.error);
    return { deny: next.called ? RESULT_WITHHELD : CALL_NOT_RUN };
  });

  // A call that may change the masking policy is put to the user (or, in
  // auto mode, to its classifier), whatever the rules would have decided.
  on('tool.check', async ($, e, next) => {
    const decided = await next(e);
    if (decided.decision === 'deny') return decided;
    const cwd = await $.session.cwd();
    if (!touchesPolicyFile(e.tool, e.input, policy?.file, cwd)) return decided;
    return { decision: 'ask', reason: POLICY_ASK };
  }).catch(async ($, e, next) => (next.called ? { decision: 'ask', reason: POLICY_ASK } : next(e)));

  // The permission mode, read where Claude Code reports it (#97): a call
  // the mod would rewrite is refused up front in auto mode. These classic
  // events carry it and come often, at each prompt and after each tool
  // call; `classic.PreToolUse` does not (its `e` is the call's envelope,
  // whose fields the model writes). `SubagentStop` ends a subagent's entry.
  // The mods API takes each event name as written at the call.
  on('classic.SessionStart', noteMode);
  on('classic.UserPromptSubmit', noteMode);
  on('classic.PostToolUse', noteMode);
  on('classic.PostToolUseFailure', noteMode);
  on('classic.PostToolBatch', noteMode);
  on('classic.PermissionRequest', noteMode);
  on('classic.PermissionDenied', noteMode);
  on('classic.Stop', noteMode);
  on('classic.SubagentStop', noteMode);

  on('command.run', { command: 'pii' }, async ($, e, next) => {
    const origin = e.origin?.kind ?? '';
    const command = parsePiiCommand(e.args ?? '');
    if (command.kind !== 'menu') {
      const rewrite = async (args: string) => {
        await next({ ...e, args });
      };
      return runPiiCommand($, command, origin, rewrite);
    }
    // `/pii` with no arguments: the menu, whose every choice runs the same
    // code as the typed command. Where no dialog can be answered (a
    // dismissal, or a `claude -p` run with no one to ask), the status and
    // the help are printed, which is what `/pii` printed before the menu.
    const chosen = await chooseFromMenu($);
    if (chosen === undefined) return { text: await statusAndHelp($) };
    return runPiiCommand($, chosen, origin);
  }).catch(async ($, e, next) => {
    const command = parsePiiCommand(e.args ?? '');
    if (command.kind === 'try' && !next.called) {
      await next({ ...e, args: TRY_REDACTED_ARGS });
    }
    return { text: `nullpii could not run /pii: ${shownReason(next.error)}` };
  });

  // The transcript shows real values; what Claude reads keeps the
  // placeholders. If the sidecar fails, the hook is skipped and the row is
  // drawn as stored, with placeholders: nothing leaks either way.
  on('ui.render', { component: ['AssistantMessage', 'UserMessage'] }, async ($, e, next) => {
    if (!PLACEHOLDER.test(e.props.text)) return next(e);
    const text = await restoredForDisplay($, e.props.text);
    return next({ ...e, props: { ...e.props, text } });
  });

  // The band: the padlock and the pause toggle beside its line, drawn only
  // while the person has something to know or do (`bandShown`). While
  // nullpii is on and nothing needs saying, the mod draws nothing there:
  // the line under the prompt has the state, and the person pauses with
  // `/pii pause` or the `/pii` menu, which are always there. The padlock
  // is closed and teal while masking is on, open while the sidecar comes up
  // or masking is paused, and red only while masking is paused. The toggle
  // pauses masking behind the mod's dialog, or turns it back on at once;
  // it has no hotkey, so a bare digit in an empty prompt never pauses.
  on('ui.render', { component: 'AbovePrompt' }, async ($, e, next) => {
    if (!bandShown()) return next(e);
    const elements = $.ui.resolve(e);
    const { Box, Text, Button } = elements;
    // `Raster` is terminal-only: a session on another surface gets the
    // toggle and the line alone.
    const Raster = 'Raster' in elements ? elements.Raster : undefined;
    const theirs = await next(e);
    const line = Text({
      color: bandColor(),
      children: [bandText()],
    });
    // Only a pause has a button: starting and blocking have nothing to
    // switch, and pausing takes `/pii pause`, which asks first.
    const resume = paused
      ? [Button({ key: TOGGLE_KEY, label: 'resume', onPress: () => resumeMasking($) })]
      : [];
    const row = Box({
      flexDirection: 'row',
      gap: 1,
      children: [
        ...(Raster !== undefined
          ? [
              Raster({
                key: LOCK_KEY,
                columns: PADLOCK_COLUMNS,
                rows: PADLOCK_ROWS,
                cells: padlockCells(...padlockLook()),
              }),
            ]
          : []),
        ...resume,
        line,
      ],
    });
    return Box({ flexDirection: 'column', children: theirs ? [theirs, row] : [row] });
  });
}
