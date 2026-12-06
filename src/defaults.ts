// SPDX-License-Identifier: Apache-2.0

//
// Single source of truth for every user-facing default in nullpii.
// Adding a new default? Put it here. Reading a default elsewhere? Import
// from here. No `?? 'auto'` / `?? MAGIC_NUMBER` scattered across modules.
//
// Strict TS index-access fallbacks (e.g. `arr[i] ?? 0` under
// `noUncheckedIndexedAccess`) are NOT user-facing defaults and stay inline.

import { notInArnSpan } from './arn-context.js';
import {
  PASSWORD_FIELD_PATTERN,
  SYMMETRIC_KEY_FIELD_PATTERN,
  TOKEN_FIELD_PATTERN,
  passwordFieldSpan,
  symmetricKeyFieldSpan,
  tokenFieldSpan,
} from './credential-fields.js';
import { DOCKER_CONFIG_AUTH_PATTERN, dockerConfigSpan } from './docker-config.js';
import { partialPemKeySpan } from './pem-partial.js';
import type { BackendName, ModelVariant, PiiCategory, UrlRelease } from './types/index.js';
import type { Recognizer, RecognizerSpan } from './types/recognizer.js';
import {
  base58CheckValid,
  basicCredentialsValid,
  codiceFiscaleValid,
  cpfValid,
  hasLetterAndDigit,
  iban97Valid,
  latLonPairInRange,
  luhnValid,
  macAddressNonReserved,
  partitaIvaValid,
  userinfoPasswordLiteral,
  vinValid,
} from './validators.js';

/** Backend chosen when the user passes nothing (or `'auto'`). The
 * ONNX model runtime today always resolves to `'cpu'` execution
 * providers + an optional accelerator fallback (`cuda` / `coreml`),
 * mapped at session construction in `nullpii.ts`. */
export const DEFAULT_BACKEND: BackendName = 'auto';

/** Model variant chosen when the user passes nothing: fp16 on CUDA when
 * the model ships it, fp32 otherwise (`onnxCandidates` in
 * `model-variant.ts`). */
export const DEFAULT_VARIANT: ModelVariant = 'auto';

/** Tokenizer file name within a model directory. */
export const TOKENIZER_FILE = 'tokenizer.json';

/** ONNX file of each precision within a model directory. */
export const MODEL_FILES = {
  fp32: 'model.onnx',
  fp16: 'model_fp16.onnx',
} as const;

/** SHA256 sidecar suffix used by `hf-hub.ts`. */
export const CHECKSUM_SUFFIX = '.sha256';

/** XDG-style cache layout. Default: `$XDG_CACHE_HOME/nullpii/` if set,
 * else `~/.cache/nullpii/`. Shared across projects on the same host. */
export const CACHE_DIR_NAME = 'nullpii';
export const CACHE_MODELS_SUBDIR = 'models';

/** Pinned default HF model repo. Hardcoded — GLiNER ONNX
 * (`model.onnx` + tokenizer + config, ~1.16 GB FP32). See
 * `model-manager.ts` for the file manifest. */
export const DEFAULT_MODEL_REPO = 'lBroth/nullpii';
/** The Hugging Face commit nullpii loads. A release refuses to publish
 * until this names a commit, never a branch (`release.yml`). */
export const DEFAULT_MODEL_REVISION = '5dd3c7991483c3b1bccb68beba53890d24cbd2d3';
/** The SHA-256 of every file nullpii fetches from `DEFAULT_MODEL_REVISION`:
 * a download or a cached copy with another hash is refused, so whoever
 * controls the repository cannot change what runs. These are the files
 * nullpii 0.5 was measured with (docs/WEIGHTS_PROVENANCE.md). */
export const DEFAULT_MODEL_SHA256: Readonly<Record<string, string>> = {
  'model.onnx': '58b6d795693fc3e79f465134a8e5acd4fa58799c6d614f1b795df24d4253313a',
  'model_fp16.onnx': '900b2b025915ca437515aa4154ee51467ab47805e67e6d883df37d69c1ae2065',
  'tokenizer.json': 'c5b8041501fcdee792b9b112dd592861f04391a24633a73fd9f05aaaf6e8eff1',
  'gliner_config.json': 'dec8f0f8a2d78af7d7c5553cf7144abc9bf06774170d9ebca6b831db6e542790',
  'tokenizer_config.json': 'c12b7b3bab6cd638f70b203daf1438bf7fedbeab4728a1e155728af9a5a55687',
};

/** The lookbehind of `core:url-userinfo-password`: a scheme, `://`, and
 * a user name up to its `:`, as before 0.6.0: the name may hold `?` and
 * `#` (`ftp://user#1:pw@host`). A query after a port
 * (`host:8080?to=a@b`) is left to `userinfoPasswordLiteral`. */
const USERINFO_BEFORE_PASSWORD =
  '(?<=\\b[A-Za-z][A-Za-z0-9+.\\-]{1,30}:\\/\\/[^\\s:/@"\'<>{}]{0,128}:)';
/** A backslash that does not open a literal `\n`, `\r` or `\t`: the
 * first reading of a password may hold one, but never runs across an
 * escaped line break or tab. */
const NOT_ESCAPED_BLANK = '\\\\(?![rnt])';
/** A host as a URL writes it (a name, an IPv4 or a bracketed IPv6) with
 * its port, then what ends an authority, a list of URLs or the markup
 * around one: `/`, `?`, `#`, a blank, a quote, a backslash (a literal
 * `\n`), `,`, `;`, a bracket or brace, `<`, `>`, `|`, `&` or the end. */
const USERINFO_HOST =
  '@(?:[A-Za-z0-9][A-Za-z0-9._-]{0,252}|\\[[0-9A-Fa-f:.]{2,45}\\])(?::\\d{1,5})?(?=[\\s/?#"\'<>{}()\\[\\]|&\\\\,;]|$)';
/** A host then a `:` (a port, or an scp-like path: `host:repo`) or the
 * start of a query (`host?to=`): after an `@`, the end of a userinfo,
 * never inside a password. */
const USERINFO_HOST_THEN_MORE = '[A-Za-z0-9][A-Za-z0-9._-]{0,252}(?::|\\?[\\w.%-]{0,64}=)';
/** The password, first reading: up to the last `@` followed by a host,
 * across `@`, `?` and `#` (`p@ss#1@db`) but not `,`, `;`, a blank, a
 * literal `\n`, `\r` or `\t`, or a host and its port, path or query, so
 * it never takes a host and what follows it (`pw@db,user=bob@corp.example`,
 * `pw@db?to=a@b.example`, `pw@host:repo@v1.2`). */
const USERINFO_PASSWORD_TO_HOST = `(?:[^\\s/"'<>{}\\\\,;@]|@(?!${USERINFO_HOST_THEN_MORE})|${NOT_ESCAPED_BLANK}){1,256}(?=${USERINFO_HOST})`;
/** The password, second reading when the first finds no such host:
 * exactly the reading before 0.6.0, up to the first `@` (`p,ss@db`,
 * `p\nass@db`). */
const USERINFO_PASSWORD_TO_FIRST_AT = `[^\\s/@"'<>{}]{1,256}(?=@[A-Za-z0-9\\[])`;
/** Pattern of `core:url-userinfo-password`. Every quantifier is bounded,
 * and a password starts only after the first `:` of a userinfo. */
const URL_USERINFO_PASSWORD_PATTERN = new RegExp(
  `${USERINFO_BEFORE_PASSWORD}(?:${USERINFO_PASSWORD_TO_HOST}|${USERINFO_PASSWORD_TO_FIRST_AT})`,
  'g',
);
/** The reading before 0.6.0, from where a password starts. */
const USERINFO_PASSWORD_TO_FIRST_AT_AT = new RegExp(USERINFO_PASSWORD_TO_FIRST_AT, 'y');

/** `Recognizer.span` hook of `core:url-userinfo-password`: the password
 * the pattern read, or, when that is no literal (`pw@your_key_here`
 * reads as a placeholder), the reading up to the first `@` if it is one:
 * a reading added in 0.6.0 never leaves in clear what the one before
 * masked. */
function userinfoPasswordSpan(m: RegExpExecArray, text: string): RecognizerSpan | null {
  if (userinfoPasswordLiteral(m[0])) return { start: m.index, end: m.index + m[0].length };
  USERINFO_PASSWORD_TO_FIRST_AT_AT.lastIndex = m.index;
  const first = USERINFO_PASSWORD_TO_FIRST_AT_AT.exec(text)?.[0];
  if (first === undefined || first === m[0] || !userinfoPasswordLiteral(first)) return null;
  return { start: m.index, end: m.index + first.length };
}

/** Built-in recognizers auto-registered on every `NullPii` instance
 * unless the user passes `recognizers: 'none'` or supplies their own
 * array via config.
 *
 * Patterns for formats with a fixed shape (URLs, emails, keys and tokens
 * with a known prefix, IBANs, cards, national ids, …), run after the
 * model.
 *
 * Order is irrelevant: overlapping spans are deduplicated, and a
 * recognizer defers only to a model span that covers its whole match. */
// The secret and token patterns below are adapted from gitleaks' default
// rules (https://github.com/gitleaks/gitleaks, MIT, Copyright (c) 2019
// Zachary Rice); see NOTICE.
export const DEFAULT_RECOGNIZERS: readonly Recognizer[] = [
  // ─── URL / Email ──────────────────────────────────────────────
  // URL: only http(s) + www. — bare-domain.tld dropped (FP-prone).
  // The URL policy (`DEFAULT_URL_RELEASES`, applied in `src/url-filter.ts`)
  // runs as a post-filter and is on by default; opt out via
  // `NullPiiConfig.urlAllowlist: 'none'`.
  {
    id: 'core:url',
    pattern: /\b(?:https?:\/\/|www\.)[^\s<>"]+/g,
    label: 'private_url',
    confidence: 0.95,
  },
  {
    id: 'core:email',
    pattern: /\b[A-Za-z0-9._%+-]{1,64}@[A-Za-z0-9.-]{1,253}\.[A-Za-z]{2,63}\b/g,
    label: 'private_email',
    confidence: 0.95,
  },

  // ─── AWS ──────────────────────────────────────────────────────
  // All access-token prefixes (A3T*, AKIA, ASIA, ABIA, ACCA).
  {
    id: 'core:aws-access-key',
    pattern: /\b(?:A3T[A-Z0-9]|AKIA|ASIA|ABIA|ACCA)[A-Z2-7]{16}\b/g,
    label: 'secret',
    confidence: 0.99,
  },
  // AWS Bedrock long-lived API key (`ABSK` prefix + 109-269 base64 chars).
  {
    id: 'core:aws-bedrock',
    pattern: /\bABSK[A-Za-z0-9+/]{109,269}={0,2}/g,
    label: 'secret',
    confidence: 0.99,
  },

  // ─── GitHub ───────────────────────────────────────────────────
  {
    id: 'core:github-pat-classic',
    pattern: /\bghp_[A-Za-z0-9]{36,255}\b/g,
    label: 'secret',
    confidence: 0.99,
  },
  {
    id: 'core:github-server-token',
    pattern: /\bghs_[A-Za-z0-9]{36,255}\b/g,
    label: 'secret',
    confidence: 0.99,
  },
  {
    id: 'core:github-oauth',
    pattern: /\bgho_[A-Za-z0-9]{36,255}\b/g,
    label: 'secret',
    confidence: 0.99,
  },
  {
    id: 'core:github-user-token',
    pattern: /\bghu_[A-Za-z0-9]{36,255}\b/g,
    label: 'secret',
    confidence: 0.99,
  },
  {
    id: 'core:github-refresh',
    pattern: /\bghr_[A-Za-z0-9]{36,255}\b/g,
    label: 'secret',
    confidence: 0.99,
  },
  {
    id: 'core:github-pat-fine-grained',
    pattern: /\bgithub_pat_[A-Za-z0-9_]{82,255}\b/g,
    label: 'secret',
    confidence: 0.99,
  },

  // ─── OpenAI / Anthropic ───────────────────────────────────────
  {
    id: 'core:openai-key',
    pattern: /\bsk-[A-Za-z0-9]{32,255}\b/g,
    label: 'secret',
    confidence: 0.95,
  },
  {
    id: 'core:anthropic-key',
    pattern: /\bsk-ant-[A-Za-z0-9_-]{50,255}\b/g,
    label: 'secret',
    confidence: 0.99,
  },
  {
    id: 'core:anthropic-admin',
    pattern: /\bsk-ant-admin01-[A-Za-z0-9_\-]{93}AA\b/g,
    label: 'secret',
    confidence: 0.99,
  },
  {
    id: 'core:anthropic-api03',
    pattern: /\bsk-ant-api03-[A-Za-z0-9_\-]{93}AA\b/g,
    label: 'secret',
    confidence: 0.99,
  },

  // ─── Stripe ───────────────────────────────────────────────────
  {
    id: 'core:stripe-key',
    pattern: /\bsk_(?:live|test)_[A-Za-z0-9]{24,255}\b/g,
    label: 'secret',
    confidence: 0.99,
  },

  // ─── 1Password / Adobe / Age / Airtable / Alibaba ─────────────
  {
    id: 'core:adobe-pwd',
    pattern:
      /\bA3-[A-Z0-9]{6}-(?:[A-Z0-9]{11}|[A-Z0-9]{6}-[A-Z0-9]{5})-[A-Z0-9]{5}-[A-Z0-9]{5}-[A-Z0-9]{5}\b/g,
    label: 'secret',
    confidence: 0.99,
  },
  {
    id: 'core:1password-vault',
    pattern: /\bops_eyJ[a-zA-Z0-9+/]{250,2048}={0,3}/g,
    label: 'secret',
    confidence: 0.99,
  },
  { id: 'core:airtable', pattern: /\bp8e-[a-zA-Z0-9]{32}\b/g, label: 'secret', confidence: 0.99 },
  {
    id: 'core:age-key',
    pattern: /AGE-SECRET-KEY-1[QPZRY9X8GF2TVDW0S3JN54KHCE6MUA7L]{58}/g,
    label: 'secret',
    confidence: 0.99,
  },
  {
    id: 'core:airtable-pat',
    pattern: /\bpat[a-zA-Z0-9]{14}\.[a-f0-9]{64}\b/g,
    label: 'secret',
    confidence: 0.99,
  },
  { id: 'core:alibaba', pattern: /\bLTAI[a-zA-Z0-9]{20}\b/g, label: 'secret', confidence: 0.99 },

  // ─── Artifactory / Atlassian ──────────────────────────────────
  {
    id: 'core:artifactory-api',
    pattern: /\bAKCp[A-Za-z0-9]{69}\b/g,
    label: 'secret',
    confidence: 0.99,
  },
  {
    id: 'core:artifactory-ref',
    pattern: /\bcmVmd[A-Za-z0-9]{59}\b/g,
    label: 'secret',
    confidence: 0.99,
  },
  {
    id: 'core:atlassian-pat',
    pattern: /\bATATT3[A-Za-z0-9_\-=]{186}\b/g,
    label: 'secret',
    confidence: 0.99,
  },

  // ─── Misc cloud / SaaS ────────────────────────────────────────
  { id: 'core:beamer', pattern: /\b4b1d[A-Za-z0-9]{38}\b/g, label: 'secret', confidence: 0.95 },
  { id: 'core:clojars', pattern: /\bCLOJARS_[a-z0-9]{60}\b/gi, label: 'secret', confidence: 0.99 },
  {
    id: 'core:codeship',
    pattern: /\bv1\.0-[a-f0-9]{24}-[a-f0-9]{146}\b/g,
    label: 'secret',
    confidence: 0.99,
  },
  {
    id: 'core:databricks',
    pattern: /\bdapi[a-f0-9]{32}(?:-\d)?\b/g,
    label: 'secret',
    confidence: 0.99,
  },
  {
    id: 'core:digitalocean-personal',
    pattern: /\bdoo_v1_[a-f0-9]{64}\b/g,
    label: 'secret',
    confidence: 0.99,
  },
  {
    id: 'core:digitalocean-oauth',
    pattern: /\bdop_v1_[a-f0-9]{64}\b/g,
    label: 'secret',
    confidence: 0.99,
  },
  {
    id: 'core:digitalocean-refresh',
    pattern: /\bdor_v1_[a-f0-9]{64}\b/g,
    label: 'secret',
    confidence: 0.99,
  },

  // ─── Slack ────────────────────────────────────────────────────
  {
    id: 'core:slack-token',
    pattern: /\bxox[baprs]-[A-Za-z0-9-]{10,255}\b/g,
    label: 'secret',
    confidence: 0.99,
  },
  {
    id: 'core:slack-user-refresh',
    pattern: /\bxoxe\.xoxp-[0-9]+-[A-Za-z0-9]+\b/g,
    label: 'secret',
    confidence: 0.99,
  },

  // ─── GitLab / SendGrid / Twilio / NPM / PyPI / HF / Mailchimp / Notion / Linear ──
  {
    id: 'core:gitlab-pat',
    pattern: /\bglpat-[A-Za-z0-9_\-]{20,255}\b/g,
    label: 'secret',
    confidence: 0.99,
  },
  {
    id: 'core:sendgrid',
    pattern: /\bSG\.[A-Za-z0-9_\-]{22}\.[A-Za-z0-9_\-]{43}\b/g,
    label: 'secret',
    confidence: 0.99,
  },
  { id: 'core:twilio-account', pattern: /\bAC[a-f0-9]{32}\b/g, label: 'secret', confidence: 0.95 },
  { id: 'core:twilio-secret', pattern: /\bSK[a-f0-9]{32}\b/g, label: 'secret', confidence: 0.95 },
  {
    id: 'core:npm-token',
    pattern: /\bnpm_[A-Za-z0-9]{36,255}\b/g,
    label: 'secret',
    confidence: 0.99,
  },
  {
    id: 'core:pypi-token',
    pattern: /\bpypi-AgEIcHlwaS5vcmc[A-Za-z0-9_\-]{50,255}\b/g,
    label: 'secret',
    confidence: 0.99,
  },
  {
    id: 'core:huggingface',
    pattern: /\bhf_[A-Za-z0-9]{34,255}\b/g,
    label: 'secret',
    confidence: 0.99,
  },
  {
    id: 'core:mailchimp',
    pattern: /\b[a-f0-9]{32}-us[0-9]{1,2}\b/g,
    label: 'secret',
    confidence: 0.95,
  },
  { id: 'core:notion', pattern: /\bsecret_[A-Za-z0-9]{43}\b/g, label: 'secret', confidence: 0.95 },
  {
    id: 'core:linear',
    pattern: /\blin_api_[A-Za-z0-9]{40,255}\b/g,
    label: 'secret',
    confidence: 0.99,
  },

  // ─── PEM / JWT ────────────────────────────────────────────────
  // Full block, header through trailer. Labels: PKCS#8 (`PRIVATE KEY`,
  // what `openssl genpkey` writes) and its `ENCRYPTED` form, RSA, DSA,
  // EC, OpenSSH, TPM2 (`TSS2`) and OpenPGP (armor ends in `BLOCK`).
  // The body never crosses a run of five dashes, so a block ends at the
  // first marker after its header: a header with no trailer (truncated
  // paste) matches nothing here (`core:pem-private-key-partial` masks it)
  // and takes no later block or text with it, and the scan from each
  // header stops at the next marker (linear time).
  // Backref `\1` requires the trailer's label to be the header's. The
  // body must hold a base64 run, so prose or code that only names the
  // markers stays readable.
  {
    id: 'core:pem-private-key',
    pattern:
      /-----BEGIN ((?:(?:RSA|DSA|EC|OPENSSH|ENCRYPTED|TSS2|PGP) )?PRIVATE KEY(?: BLOCK)?)-----(?=(?:[^-]|-(?!----))*?[A-Za-z0-9+/]{16})(?:[^-]|-(?!----))*-----END \1-----/g,
    label: 'secret',
    confidence: 0.99,
  },
  {
    id: 'core:jwt',
    pattern: /\beyJ[A-Za-z0-9_\-]{8,2048}\.[A-Za-z0-9_\-]{8,2048}\.[A-Za-z0-9_\-]{8,2048}\b/g,
    label: 'secret',
    confidence: 0.95,
  },
  // A PEM private key block with one marker in the text (a paste cut
  // short, a window that starts inside the block): the marker and the
  // base64 lines on its open side. The pattern finds the markers; the
  // walk over the lines is a function, linear in the text
  // (`pem-partial.ts`). A whole block is `core:pem-private-key`'s.
  {
    id: 'core:pem-private-key-partial',
    pattern:
      /-----(BEGIN|END) ((?:(?:RSA|DSA|EC|OPENSSH|ENCRYPTED|TSS2|PGP) )?PRIVATE KEY(?: BLOCK)?)-----/g,
    label: 'secret',
    confidence: 0.99,
    span: partialPemKeySpan,
  },
  // An unsecured JWT (RFC 7519 §6: an empty signature) or one cut before
  // its signature, which `core:jwt` misses: it needs three segments. Both
  // segments are base64url JSON objects (`eyJ` is `{"`).
  {
    id: 'core:jwt-unsigned',
    pattern: /\beyJ[A-Za-z0-9_\-]{8,2048}\.eyJ[A-Za-z0-9_\-]{8,2048}(?:\.[A-Za-z0-9_\-]{0,2048})?/g,
    label: 'secret',
    confidence: 0.95,
  },

  // ─── Credentials in HTTP headers and URLs ─────────────────────
  // The token after `Basic` (RFC 7617), kept only when it decodes to
  // `user:password`.
  {
    id: 'core:basic-auth',
    pattern: /(?<=\bBasic[ \t]{1,4})[A-Za-z0-9+/]{6,512}={0,2}(?![A-Za-z0-9+/=])/gi,
    label: 'secret',
    confidence: 0.95,
    validate: basicCredentialsValid,
  },
  // The token after `Bearer` (RFC 6750 §2.1, b64token): at least 16
  // characters with a letter and a digit, so a word stays readable; a
  // template (`Bearer ${token}`, `Bearer <token>`) never matches, and a
  // file path (`Bearer /usr/local/bin/tool2`) is not taken.
  {
    id: 'core:bearer-token',
    pattern: /(?<=\bBearer[ \t]{1,4})[A-Za-z0-9._~+/\-]{16,4096}={0,2}(?![A-Za-z0-9._~+/=\-])/gi,
    label: 'secret',
    confidence: 0.95,
    validate: hasLetterAndDigit,
  },
  // The password in a URL's userinfo, any scheme (RFC 3986 §3.2.1:
  // `postgres://user:PASS@host`, `amqp://`, `nats://`, `redis://:PASS@`):
  // the password only, so the rest of the URL stays readable. A
  // reference, a mask or a stand-in (`${DB_PASSWORD}`, `%(password)s`,
  // `****`, `password`, `changeme`) is left alone. `core:url` covers
  // http(s) URLs whole. The password runs to the last `@` followed by a
  // host and the end of the authority, so an unencoded `@`, `?` or `#`
  // in it (`app:p@ss#1@db`) is masked with it, and an `@` after the host
  // (`u:pw@host?to=a@b`, `u:pw@db,user=bob@corp`) is not taken for it.
  {
    id: 'core:url-userinfo-password',
    pattern: URL_USERINFO_PASSWORD_PATTERN,
    label: 'secret',
    confidence: 0.95,
    span: userinfoPasswordSpan,
  },
  // A base64 Docker registry config (`.dockerconfigjson` of a Kubernetes
  // secret, a CI variable holding `~/.docker/config.json`), which holds
  // each registry's `auth`: the encodings of `{"auths":` as compact JSON,
  // with a space, or pretty-printed with 2 or 4 spaces or a tab, on one
  // line or wrapped as `base64` and `openssl base64` print it
  // (`docker-config.ts`).
  {
    id: 'core:docker-config-auth',
    pattern: DOCKER_CONFIG_AUTH_PATTERN,
    label: 'secret',
    confidence: 0.99,
    span: dockerConfigSpan,
  },

  // ─── Credentials after a credential-named key ─────────────────
  // The literal after a key that names a password (`db_password=`,
  // `"passwd": "`, `--password `) or a token (`api_key: `, `jwt_secret=`,
  // `"user_token"=>"`, `session_id=`): the value only. The key list is
  // `credential-keys.ts`, shared with the UUID filter; the value rules
  // (a literal, not a reference, call, placeholder, type, path, URL or
  // UUID; 6+ characters for a password, 16+ with a letter and a digit
  // for a token) are `credential-fields.ts`.
  {
    id: 'core:password-field',
    pattern: PASSWORD_FIELD_PATTERN,
    label: 'secret',
    confidence: 0.95,
    span: passwordFieldSpan,
  },
  {
    id: 'core:token-field',
    pattern: TOKEN_FIELD_PATTERN,
    label: 'secret',
    confidence: 0.95,
    span: tokenFieldSpan,
  },
  // A symmetric key in base64 after a key whose last word is `key`
  // (`--key=`, `encryption_key: `, `APP_KEY=base64:`): the value only,
  // and only when it decodes to 16, 24, 32 or 64 bytes (AES-128/192/256,
  // a 512-bit HMAC key) and mixes upper case, lower case and digits.
  // Public, database, cache, host, SSH and PGP keys stay readable.
  {
    id: 'core:symmetric-key-field',
    pattern: SYMMETRIC_KEY_FIELD_PATTERN,
    label: 'secret',
    confidence: 0.95,
    span: symmetricKeyFieldSpan,
  },

  // ─── Google / Discord / Telegram / Mailgun / Mapbox / Square / PayPal / Heroku ──
  {
    id: 'core:google-api',
    pattern: /\bAIza[0-9A-Za-z_\-]{35}\b/g,
    label: 'secret',
    confidence: 0.99,
  },
  {
    id: 'core:discord-webhook',
    pattern: /https:\/\/discord(?:app)?\.com\/api\/webhooks\/\d+\/[A-Za-z0-9_\-]+/g,
    label: 'secret',
    confidence: 0.99,
  },
  {
    id: 'core:discord-bot',
    pattern: /\b[MN][A-Za-z\d]{23}\.[\w-]{6}\.[\w-]{27,255}\b/g,
    label: 'secret',
    confidence: 0.95,
  },
  {
    id: 'core:telegram-bot',
    pattern: /\b\d{8,10}:[A-Za-z0-9_\-]{35}\b/g,
    label: 'secret',
    confidence: 0.95,
  },
  { id: 'core:mailgun', pattern: /\bkey-[a-f0-9]{32}\b/g, label: 'secret', confidence: 0.95 },
  {
    id: 'core:mapbox',
    pattern: /\bpk\.eyJ1Ijoi[A-Za-z0-9_\-]+\.eyJ[A-Za-z0-9_\-]+\.[A-Za-z0-9_\-]+\b/g,
    label: 'secret',
    confidence: 0.99,
  },
  {
    id: 'core:square-access',
    pattern: /\bEAA[A-Za-z0-9_\-]{200,400}\b/g,
    label: 'secret',
    confidence: 0.99,
  },
  {
    id: 'core:paypal-braintree',
    pattern: /\baccess_token\$production\$[a-z0-9]{16}\$[a-f0-9]{32}\b/g,
    label: 'secret',
    confidence: 0.99,
  },
  {
    id: 'core:heroku-api',
    pattern: /\bheroku_api_key=[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/g,
    label: 'secret',
    confidence: 0.95,
  },

  // ─── Account-number patterns ──────────────────────────────────
  // IBAN — `\s?` (any whitespace) between every group so PDF / human-typed
  // forms with spaces between country-check and bank-code (e.g. `GB29 NWBK
  // …`, `DE89 3704 …`) match alongside compact forms (`IT60X05428…`).
  // PDF NBSP / U+202F separators count as `\s`. Validated via mod-97
  // checksum to drop coincidental country-prefix shapes.
  {
    id: 'core:iban',
    pattern: /\b[A-Z]{2}\d{2}\s?[A-Z0-9]{1,4}(?:\s?\d{4}){2,5}(?:\s?\d{1,4})?\b/g,
    label: 'account_number',
    confidence: 0.95,
    validate: iban97Valid,
  },
  // Credit card (13-19 digits, optional `-`/`.`/space). Validated via Luhn.
  // 13 is the smallest issued card today (old Visa); 12-digit Luhn-passing
  // sequences are typically long phone numbers / IDs and tagging them as
  // `account_number` is a measurable FP source on bench corpora.
  {
    id: 'core:credit-card',
    pattern: /\b(?:\d[ \-.]?){13,19}\b/g,
    label: 'account_number',
    confidence: 0.95,
    validate: luhnValid,
  },
  { id: 'core:ssn', pattern: /\b\d{3}-\d{2}-\d{4}\b/g, label: 'account_number', confidence: 0.9 },
  // BTC Legacy/P2SH addresses validated via base58check
  // checksum. Drops prose-token false positives that share the
  // base58 shape (e.g. `Order ID: 1A2B3C4D5E6F...`).
  {
    id: 'core:btc-legacy-1',
    pattern: /\b1[A-HJ-NP-Za-km-z1-9]{25,34}\b/g,
    label: 'account_number',
    confidence: 0.95,
    validate: base58CheckValid,
  },
  {
    id: 'core:btc-p2sh',
    pattern: /\b3[A-HJ-NP-Za-km-z1-9]{25,34}\b/g,
    label: 'account_number',
    confidence: 0.95,
    validate: base58CheckValid,
  },
  {
    id: 'core:btc-bech32',
    pattern: /\bbc1[a-z0-9]{39,59}\b/g,
    label: 'account_number',
    confidence: 0.95,
  },
  {
    id: 'core:eth-address',
    pattern: /\b0x[a-fA-F0-9]{40}\b/g,
    label: 'account_number',
    confidence: 0.95,
  },
  // MAC — lookbehind/lookahead bound to single-octet boundary. Labelled
  // `private_mac` (separate from `private_ip`) so consumers that group
  // spans by label keep hardware identifiers distinct from IPv4/IPv6.
  {
    id: 'core:mac',
    pattern: /(?<![:0-9A-Fa-f])[0-9A-Fa-f]{2}(?::[0-9A-Fa-f]{2}){5}(?![:0-9A-Fa-f])/g,
    label: 'private_mac',
    confidence: 0.85,
    validate: macAddressNonReserved,
  },
  // IPv4 — octet-bounded to reject version strings.
  {
    id: 'core:ipv4',
    pattern: /\b(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)(?:\.(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)){3}\b/g,
    label: 'private_ip',
    confidence: 0.85,
  },
  {
    id: 'core:ipv6-full',
    pattern: /\b(?:[0-9a-fA-F]{1,4}:){7}[0-9a-fA-F]{1,4}\b/g,
    label: 'private_ip',
    confidence: 0.85,
    span: notInArnSpan,
  },
  {
    id: 'core:ipv6-compressed',
    pattern:
      /\b(?:[0-9a-fA-F]{1,4}:){1,7}:|:(?::[0-9a-fA-F]{1,4}){1,7}|(?:[0-9a-fA-F]{1,4}:){1,6}:[0-9a-fA-F]{1,4}\b/g,
    label: 'private_ip',
    confidence: 0.85,
    span: notInArnSpan,
  },

  // ─── National IDs ─────────────────────────────────────────────
  {
    id: 'core:dni-spain',
    pattern: /\b\d{8}[A-HJ-NP-TV-Z]\b/g,
    label: 'account_number',
    confidence: 0.9,
  },
  {
    id: 'core:cpf-brazil',
    pattern: /\b\d{3}\.\d{3}\.\d{3}-\d{2}\b/g,
    label: 'account_number',
    confidence: 0.99,
    validate: cpfValid,
  },
  { id: 'core:ein-us', pattern: /\b\d{2}-\d{7}\b/g, label: 'account_number', confidence: 0.85 },
  // Italian Codice Fiscale — Validated via per-character
  // odd/even position weights + final-letter check (drops shape
  // matches that don't satisfy the official checksum).
  {
    id: 'core:cf-italy',
    // Omocodic letters (L–V) may stand in for digits; any case.
    pattern:
      /\b[A-Z]{6}[\dLMNPQRSTUV]{2}[A-EHLMPRST][\dLMNPQRSTUV]{2}[A-Z][\dLMNPQRSTUV]{3}[A-Z]\b/gi,
    label: 'account_number',
    confidence: 0.99,
    validate: codiceFiscaleValid,
  },
  // Italian Partita IVA. Context REQUIRED: a bare `\d{11}` + checksum
  // passed ~10% of random 11-digit runs and was removed in #38. Anchored
  // on the keyword (P.IVA, Partita IVA, VAT number, …) or the `IT` VAT
  // prefix, then checked on office code and check digit.
  {
    id: 'core:piva-italy-context',
    pattern:
      /(?<=\b(?:p\.?\s?iva|partita\s{1,3}iva|vat(?:\s{0,3}(?:no|number|nr|n°|id|reg(?:istration)?))?|ust-?id(?:nr)?)[\s:.#n°]{0,8})(?:IT\s?)?\d{11}\b/gi,
    label: 'account_number',
    confidence: 0.95,
    validate: partitaIvaValid,
  },
  {
    id: 'core:piva-italy-prefixed',
    pattern: /\bIT\d{11}\b/g,
    label: 'account_number',
    confidence: 0.9,
    validate: partitaIvaValid,
  },

  // ─── Cloud / payment provider secrets (more than the AKIA + ghp_ already above) ──
  // AWS secret access key — only fired when the canonical hint
  // `aws_secret_access_key=...` precedes the 40-char base64-ish token.
  // Free-form 40-char base64 strings are too common to flag without an
  // anchor.
  {
    id: 'core:aws-secret-key-hinted',
    pattern: /aws_secret_access_key\s*[:=]\s*([A-Za-z0-9/+=]{40})/gi,
    label: 'secret',
    confidence: 0.95,
  },
  // Azure storage / event-hub connection string fragment.
  {
    id: 'core:azure-connection-string',
    pattern: /AccountKey=[A-Za-z0-9+/=]{40,}/g,
    label: 'secret',
    confidence: 0.99,
  },
  // Stripe live secret key (`sk_live_...`). Test keys (`sk_test_...`)
  // are public-by-design — not flagged.
  {
    id: 'core:stripe-live-key',
    pattern: /\bsk_live_[A-Za-z0-9]{24,}\b/g,
    label: 'secret',
    confidence: 0.99,
  },
  // ─── Phone — anchored on `+` for international, context-anchored for domestic ──
  {
    id: 'core:phone-international',
    pattern: /\+\d{1,3}[\s\-.]?\(?\d{1,4}\)?[\s\-.]?\d{2,4}[\s\-.]?\d{3,8}/g,
    label: 'private_phone',
    confidence: 0.85,
  },
  // Domestic IT (Tel: 02 3456789). REQUIRED leading context.
  {
    id: 'core:phone-it-domestic',
    pattern: /\b(?:tel|telefono|phone|cell|cellulare|mobile)[\s:.]+(0\d{1,2}[\s\-.]?\d{6,9})\b/gi,
    label: 'private_phone',
    confidence: 0.85,
  },
  // Domestic FR.
  {
    id: 'core:phone-fr-domestic',
    pattern: /\b(?:tel|t[eé]l[eé]phone|portable|mobile|gsm)[\s:.]+(0[1-9](?:[\s\-.]?\d{2}){4})\b/gi,
    label: 'private_phone',
    confidence: 0.85,
  },
  // Domestic ES.
  {
    id: 'core:phone-es-domestic',
    pattern:
      /\b(?:tel|tel[eé]fono|m[oó]vil|cell|cellular|phone)[\s:.]+([6-9]\d{2}[\s\-.]?\d{3}[\s\-.]?\d{2}[\s\-.]?\d{2})\b/gi,
    label: 'private_phone',
    confidence: 0.85,
  },

  // ─── Passport numbers (context-anchored where ambiguous) ──────────
  // Pattern strategy: prefer context-anchored ("passport", "passeport",
  // "passaporto", "passnummer", "P/N") to keep precision high. Add
  // syntax-only patterns ONLY where the format is unique enough that
  // standalone matching is acceptable (US: letter + 8 digits; UK: 9
  // digits → REQUIRES context due to FP rate). The international
  // ICAO 9303 MRZ format is too dataset-specific to ship by default.
  {
    // US passport book/card: 1 letter + 8 digits (I/O/Q excluded to
    // avoid digit confusion). Context REQUIRED — the uncontexted shape
    // collides with `id_card:` / `License:` / generic ID-number
    // formats (measured precision ~14% on nullpii-bench standalone).
    id: 'core:passport-us-context',
    pattern: /(?<=\bpassport(?:\s{0,3}(?:no|number|nbr|#))?[\s:.]{1,8})[A-HJ-NPR-Z]\d{8}\b/gi,
    label: 'private_passport',
    confidence: 0.97,
  },
  {
    // Italian passport context: 2 letters + 7 digits (post-2006).
    // Uncontexted variant dropped — `[A-Z]{2}\d{7}` collides with SKUs,
    // model numbers, ISBNs on free text. Generic context fallback
    // (`core:passport-generic-context`) covers prose with the keyword.
    id: 'core:passport-it-context',
    pattern: /(?<=\b(?:passaporto|passport)[\s:.n°]{1,8})[A-Z]{2}\d{7}\b/gi,
    label: 'private_passport',
    confidence: 0.97,
  },
  {
    // UK passport: 9 digits. Pure digits — context REQUIRED.
    id: 'core:passport-uk-context',
    pattern: /(?<=\bpassport(?:\s{0,3}(?:no|number))?[\s:.#]{1,8})\d{9}\b/gi,
    label: 'private_passport',
    confidence: 0.95,
  },
  {
    // German passport context: typically C/F/G + 9 alphanumeric.
    // Uncontexted variant dropped — `[CFGRPT][0-9A-Z]{9}` collides
    // with serial numbers and product codes on free text.
    id: 'core:passport-de-context',
    pattern: /(?<=\b(?:passnummer|reisepass|passport)[\s:.#]{1,8})[CFGRPT][0-9A-Z]{9}\b/gi,
    label: 'private_passport',
    confidence: 0.95,
  },
  {
    // French passport: 9 alphanumeric chars, typically 2 digit + 2 letter + 5 digit.
    id: 'core:passport-fr-context',
    pattern: /(?<=\b(?:passeport|passport)[\s:.n°]{1,8})[0-9]{2}[A-Z]{2}[0-9]{5}\b/gi,
    label: 'private_passport',
    confidence: 0.95,
  },
  {
    // Spanish passport context: 3 letters + 6 digits.
    // Uncontexted variant dropped — overlaps with airline locators,
    // booking refs, ISBN-like sequences. Keep context-anchored only.
    id: 'core:passport-es-context',
    pattern: /(?<=\b(?:pasaporte|passport)[\s:.n°#]{1,8})[A-Z]{3}\d{6}\b/gi,
    label: 'private_passport',
    confidence: 0.95,
  },
  {
    // Generic context-anchored passport (fallback for jurisdictions we
    // don't ship explicit patterns for). Matches 6-12 alphanumeric
    // after a passport keyword; required context keeps FP low.
    id: 'core:passport-generic-context',
    pattern:
      /(?<=\b(?:passport|passeport|passaporto|passnummer|reisepass|pasaporte|paszport|paspoort)[\s:.n°#-]{1,8})[A-Z0-9]{6,12}\b/gi,
    label: 'private_passport',
    confidence: 0.9,
  },

  // ─── Driver licence numbers (context REQUIRED — formats too varied) ─
  // Driver licence formats are jurisdiction-specific and frequently
  // collide with phone numbers, account IDs, or SSN-shape strings.
  // Context anchor is mandatory; high-confidence cells stay.
  {
    id: 'core:driver-license-generic-context',
    pattern:
      /(?<=\b(?:driver(?:'s|s)?\s{0,3}(?:lic(?:ence|ense)|dl)|dln|dl#|patente|permis(?:\s{0,3}de\s{0,3}conduire)?|f[üu]hrerschein|carnet\s{0,3}de\s{0,3}conducir|rijbewijs|cnh|c[aá]rt[ae]\s{0,3}de\s{0,3}condu[çc][ãa]o)[\s:.#]{1,8})[A-Z0-9][A-Z0-9\-]{4,18}[A-Z0-9]\b/gi,
    label: 'private_driver_license',
    confidence: 0.95,
  },
  {
    // California: letter + 7 digits.
    id: 'core:driver-license-ca-context',
    pattern: /(?<=\b(?:DL|driver\s{0,3}license)[\s:.#]{1,8})[A-Z]\d{7}\b/gi,
    label: 'private_driver_license',
    confidence: 0.95,
  },
  {
    // New York: 9 digits OR 1 letter + 18 digits.
    id: 'core:driver-license-ny-context',
    pattern: /(?<=\b(?:NY\s{0,3}DL|driver\s{0,3}license)[\s:.#]{1,8})(?:\d{9}|[A-Z]\d{18})\b/gi,
    label: 'private_driver_license',
    confidence: 0.95,
  },
  {
    // Italian patente: 1 letter + 1 alpha + 7 digits + 1 letter (10 chars).
    id: 'core:driver-license-it-context',
    pattern:
      /(?<=\b(?:patente(?:\s{0,3}di\s{0,3}guida)?|n\.?\s{0,3}patente)[\s:.#]{1,8})[A-Z]{1,2}\d{7}[A-Z]\b/gi,
    label: 'private_driver_license',
    confidence: 0.95,
  },

  // ─── Vehicle identifiers ──────────────────────────────────────────
  // VIN: 17-char alphanumeric with mod-11 weighted check digit at pos 9.
  // Validator drops shape matches that don't satisfy ISO 3779.
  {
    id: 'core:vin',
    pattern: /\b[A-HJ-NPR-Z0-9]{17}\b/g,
    label: 'private_vehicle_id',
    confidence: 0.9,
    validate: vinValid,
  },
  // License plates (per-country canonical formats — keep tight).
  {
    // Italian plates (post-1994): 2 letters + 3 digits + 2 letters.
    id: 'core:plate-it',
    pattern: /\b[A-Z]{2}\s?\d{3}\s?[A-Z]{2}\b/g,
    label: 'private_vehicle_id',
    confidence: 0.85,
  },
  {
    // French plates (post-2009): 2 letters - 3 digits - 2 letters.
    id: 'core:plate-fr',
    pattern: /\b[A-Z]{2}-\d{3}-[A-Z]{2}\b/g,
    label: 'private_vehicle_id',
    confidence: 0.9,
  },
  {
    // German plates: 1-3 letters + dash + 1-2 letters + 1-4 digits.
    id: 'core:plate-de',
    pattern: /\b[A-Z]{1,3}-[A-Z]{1,2}\s?\d{1,4}\b/g,
    label: 'private_vehicle_id',
    confidence: 0.85,
  },
  {
    // UK plates (post-2001): 2 letters + 2 digits + space + 3 letters.
    id: 'core:plate-uk',
    pattern: /\b[A-Z]{2}\d{2}\s?[A-Z]{3}\b/g,
    label: 'private_vehicle_id',
    confidence: 0.85,
  },
  {
    // Spanish plates (post-2000): 4 digits + 3 letters (no vowels).
    id: 'core:plate-es',
    pattern: /\b\d{4}\s?[BCDFGHJKLMNPRSTVWXYZ]{3}\b/g,
    label: 'private_vehicle_id',
    confidence: 0.85,
  },
  {
    // US plates — too varied per state; context-anchored only.
    id: 'core:plate-us-context',
    pattern:
      /(?<=\b(?:license\s{0,3}plate|plate(?:\s{0,3}number)?|tag)[\s:.#]{1,8})[A-Z0-9\-]{3,8}\b/gi,
    label: 'private_vehicle_id',
    confidence: 0.9,
  },

  // ─── Geolocation (lat/lon decimal pairs + DMS notation) ───────────
  // Decimal degree pairs: requires BOTH lat and lon separated by `,`
  // (with optional whitespace). Range-validated — pure decimals in
  // `[-180, 180]` are too common in arbitrary text to flag standalone.
  {
    id: 'core:geo-latlon-decimal',
    pattern: /-?\d{1,3}\.\d{2,8}\s*,\s*-?\d{1,3}\.\d{2,8}/g,
    label: 'private_geolocation',
    confidence: 0.9,
    validate: latLonPairInRange,
  },
  {
    // DMS (Degrees Minutes Seconds) with hemisphere letter — high
    // precision, low FP because the °'" sequence is distinctive.
    id: 'core:geo-dms',
    pattern: /\d{1,3}°\s?\d{1,2}['′]\s?\d{1,2}(?:\.\d+)?["″]?\s?[NSEW]/g,
    label: 'private_geolocation',
    confidence: 0.95,
  },
  {
    // Context-anchored decimal lat OR lon (drops the strict pairing
    // requirement when the user explicitly says "latitude: X").
    id: 'core:geo-context',
    pattern:
      /(?<=\b(?:lat(?:itude)?|lon(?:gitude)?|lng|gps|coord(?:inate)?s?)[\s:=]{1,8})-?\d{1,3}\.\d{2,8}\b/gi,
    label: 'private_geolocation',
    confidence: 0.9,
  },

  // ─── HIPAA-coverage extensions to account_number ──────────────────
  // Medicare Beneficiary Identifier (MBI): 11 chars, structured
  // (digit/letter pattern excludes S, L, O, I, B, Z; explicit ordering).
  {
    id: 'core:mbi-us',
    pattern: /\b[1-9][AC-HJ-NP-Z]\d[AC-HJ-NP-Z0-9]\d[AC-HJ-NP-Z]\d[AC-HJ-NP-Z]{2}\d{2}\b/g,
    label: 'account_number',
    confidence: 0.95,
  },
  {
    // Medicare HIC (legacy, pre-MBI): SSN + 1-2 letter suffix.
    id: 'core:medicare-hic-legacy',
    pattern: /\b\d{3}-?\d{2}-?\d{4}[A-Z]{1,2}\b/g,
    label: 'account_number',
    confidence: 0.9,
  },
  {
    // NPI (National Provider Identifier): 10 digits. Context-anchored
    // on `NPI` / `provider id|number|#` — bare `\b\d{10}\b` collides
    // with NA phones (no country code), order IDs, timestamps, and the
    // generic `luhnValid` validator rejects sub-13-digit inputs by
    // design, so the structural gate must be the context anchor.
    // (CMS-spec NPI Luhn requires prefixing `80840` for the full
    // 15-digit check — not implemented here; context anchor is enough.)
    id: 'core:npi-us-context',
    pattern: /(?<=\b(?:npi|provider(?:\s{0,3}(?:id|number|#))?)[\s:.#]{1,8})\d{10}\b/gi,
    label: 'account_number',
    confidence: 0.9,
  },
  {
    // Insurance policy / member number (context-anchored).
    id: 'core:insurance-policy-context',
    pattern:
      /(?<=\b(?:policy(?:\s{0,3}(?:no|number|#))?|member(?:\s{0,3}id)?|subscriber(?:\s{0,3}id)?|group(?:\s{0,3}(?:no|#))?)[\s:.#]{1,8})[A-Z0-9][A-Z0-9\-]{5,18}[A-Z0-9]\b/gi,
    label: 'account_number',
    confidence: 0.9,
  },
  {
    // Professional / certificate licence (context-anchored).
    id: 'core:certificate-context',
    pattern:
      /(?<=\b(?:cert(?:ificate)?(?:\s{0,3}(?:no|number|#))?|licen[cs]e(?:\s{0,3}(?:no|number|#))?(?!\s{0,8}plate)|registration(?:\s{0,3}(?:no|#))?)[\s:.#]{1,8})[A-Z0-9][A-Z0-9\-]{4,18}[A-Z0-9]\b/gi,
    label: 'account_number',
    confidence: 0.85,
  },
  {
    // Device serial (context-anchored — generic device IDs).
    id: 'core:device-serial-context',
    pattern:
      /(?<=\b(?:s\/?n|serial(?:\s{0,3}(?:no|number|#))?|imei|udid|device\s{0,3}id)[\s:.#]{1,8})[A-Z0-9][A-Z0-9\-]{6,30}[A-Z0-9]\b/gi,
    label: 'account_number',
    confidence: 0.85,
  },
  {
    // IMEI context-anchored: 15 digits, Luhn-validated. Bare 15-digit
    // Luhn sequences appear occasionally in transaction IDs and barcodes;
    // anchor on an explicit IMEI / device keyword to avoid asymmetric
    // FPs vs competitors that don't ship a standalone IMEI rule.
    id: 'core:imei-context',
    pattern: /(?<=\b(?:imei|device(?:\s{0,3}(?:id|imei|#))?)[\s:.#]{1,8})\d{15}\b/gi,
    label: 'account_number',
    confidence: 0.95,
    validate: luhnValid,
  },
];

/** Built-in URL policy (`NullPiiConfig.urlAllowlist`): how much of a clean
 * URL on each host stays readable (a URL with credentials, a second URL,
 * a credential-like query parameter or another PII span inside it is
 * never released). A key is an exact host, or `*.` and a
 * domain for the domain and every subdomain; a host matching no key is
 * masked. Hosts that serve customer consoles under a subdomain
 * (`console.aws.amazon.com`, `console.anthropic.com`) are listed exactly,
 * so those consoles stay masked. */
export const DEFAULT_URL_RELEASES: Readonly<Record<string, UrlRelease>> = {
  // This machine: a coding agent calls its own dev servers and local
  // services (`curl http://127.0.0.1:8787/health`), and a masked URL
  // there would stop the command. Only the loopback names and addresses
  // and the unspecified address servers bind to; a private-network
  // address is not on this list.
  localhost: 'full',
  '127.0.0.1': 'full',
  '[::1]': 'full',
  '0.0.0.0': 'full',
  // Source hosting. Paths name users and repositories, private ones
  // included; set these to 'host' to keep only the host readable. Whole
  // URLs are the default because links to public repositories and issues
  // are most of what a coding agent reads, and masking their paths cost
  // the traces 0.04 of char-F2 on the tuning set. A link
  // whose query carries a credential is never released (url-filter).
  '*.github.com': 'full',
  '*.githubusercontent.com': 'full',
  '*.gitlab.com': 'full',
  '*.bitbucket.org': 'full',
  '*.codeberg.org': 'full',
  '*.sourceforge.net': 'full',
  '*.huggingface.co': 'full',
  // Package registries and the tarball hosts lockfiles cite
  // (`registry.npmjs.org`, `files.pythonhosted.org`): paths name public
  // packages.
  '*.npmjs.com': 'full',
  '*.npmjs.org': 'full',
  '*.yarnpkg.com': 'full',
  '*.pypi.org': 'full',
  '*.pythonhosted.org': 'full',
  '*.crates.io': 'full',
  '*.rubygems.org': 'full',
  '*.packagist.org': 'full',
  '*.nuget.org': 'full',
  '*.maven.org': 'full',
  // Reference, standards and language documentation.
  '*.wikipedia.org': 'full',
  '*.wikimedia.org': 'full',
  '*.mozilla.org': 'full',
  '*.w3.org': 'full',
  '*.whatwg.org': 'full',
  '*.rfc-editor.org': 'full',
  '*.ietf.org': 'full',
  '*.iso.org': 'full',
  '*.unicode.org': 'full',
  '*.iana.org': 'full',
  '*.apache.org': 'full',
  '*.python.org': 'full',
  '*.nodejs.org': 'full',
  '*.rust-lang.org': 'full',
  '*.golang.org': 'full',
  '*.go.dev': 'full',
  '*.kotlinlang.org': 'full',
  '*.scala-lang.org': 'full',
  '*.typescriptlang.org': 'full',
  // Vendor sites: the public site and its documentation only.
  'anthropic.com': 'full',
  'docs.anthropic.com': 'full',
  'openai.com': 'full',
  'deepmind.com': 'full',
  'mistral.ai': 'full',
  'docs.mistral.ai': 'full',
  'oracle.com': 'full',
  'docs.oracle.com': 'full',
  'aws.amazon.com': 'full',
  'docs.aws.amazon.com': 'full',
  'cloud.google.com': 'full',
  'azure.microsoft.com': 'full',
  'docs.microsoft.com': 'full',
  'learn.microsoft.com': 'full',
  // Q&A.
  '*.stackoverflow.com': 'full',
  '*.stackexchange.com': 'full',
  '*.serverfault.com': 'full',
  '*.superuser.com': 'full',
  // Project infrastructure READMEs link to: status badges, CI, coverage,
  // dependency and funding pages, public package CDNs.
  '*.shields.io': 'full',
  '*.badgen.net': 'full',
  '*.fury.io': 'full',
  '*.nodei.co': 'full',
  '*.npm.im': 'full',
  '*.packagequality.com': 'full',
  '*.travis-ci.org': 'full',
  '*.travis-ci.com': 'full',
  '*.circleci.com': 'full',
  '*.appveyor.com': 'full',
  '*.coveralls.io': 'full',
  '*.codecov.io': 'full',
  '*.david-dm.org': 'full',
  '*.snyk.io': 'full',
  '*.tidelift.com': 'full',
  '*.opencollective.com': 'full',
  '*.jsdelivr.com': 'full',
  '*.jsdelivr.net': 'full',
  '*.unpkg.com': 'full',
};

/** Directory and file name of the shared config file under the XDG config
 * home (`~/.config/nullpii/config.json`). */
export const CONFIG_DIR_NAME = 'nullpii';
export const CONFIG_FILE_NAME = 'config.json';

/** Largest config file accepted. The policy is a few hundred bytes; a
 * larger file is a mistake, not a policy. */
export const MAX_CONFIG_FILE_BYTES = 64 * 1024;

/** Categories left readable when no `disabledCategories` is configured.
 * nullpii is built for coding agents: by default it masks what is
 * dangerous to hand to a model (secrets, contact details and addresses,
 * ids and accounts, people's names) and leaves readable what the agent
 * needs to do its work and identifies no one on its own: companies, jobs,
 * honorifics, demographic and sensitive attributes, and dates (the model
 * does not tell a birth date from a deadline). Set `disabledCategories`
 * to `[]` to mask every category. */
export const DEFAULT_DISABLED_CATEGORIES: readonly PiiCategory[] = [
  'private_organization',
  'private_occupation',
  'private_demographic',
  'private_sensitive',
  'private_title',
  'private_date',
];

/** Tools whose arguments get real values back when no `restoreTools` is
 * configured: the file tools of coding agents, which run on this machine.
 * Tools that send data elsewhere (`WebFetch`, `WebSearch`, MCP tools)
 * keep the placeholders, and so does every shell tool (`Bash`, `bash`,
 * `shell`, …), whatever this list says (SECURITY.md). */
export const DEFAULT_RESTORE_TOOLS: readonly string[] = [
  // Claude Code.
  'Read',
  'Edit',
  'MultiEdit',
  'Write',
  'NotebookEdit',
  'Grep',
  'Glob',
  // The patch tool of OpenAI-style coding agents.
  'apply_patch',
];

/** Whether `DEFAULT_RECOGNIZERS` are auto-registered on every
 * `NullPii` instance. Override with `new NullPii({ recognizers: 'none' })`
 * or supply a custom list via `recognizers: [...]`. */
export const DEFAULT_RECOGNIZERS_ENABLED = true;

/** Whether to trim leading/trailing whitespace + common punctuation
 * from span edges as a final post-pass. Helps partial-match scoring
 * (IoU >= 0.5) where the model includes trailing dots / brackets that
 * ground-truth annotations exclude. */
export const DEFAULT_BOUNDARY_REFINE = true;

/** Characters trimmed from span edges when boundary-refine is on. */
export const BOUNDARY_REFINE_TRIM_CHARS = ' \t\n\r,.;:!?"\'()[]{}<>';

/** Default GLiNER decode threshold. Spans with sigmoid score below this
 * are dropped during the model decode pass (`decodeGlinerLogits`).
 *
 * 0.05, not the GLiNER-customary 0.5: for redaction a missed character
 * leaks while an extra one only costs context. Selected on the tuning
 * heldouts by label-agnostic char-level F2 (recall-weighted), under a
 * cap on extra masking of developer content (code, markdown, JSON);
 * see `packages/eval/METHOD.md`. Labels
 * that need a higher cut are listed in `DEFAULT_CATEGORY_THRESHOLDS`. */
export const DEFAULT_DECODE_THRESHOLD = 0.05;

/** Post-filter thresholds applied per label when the caller sets no
 * `categoryThresholds`. IP and MAC addresses keep 0.5: the recognizer
 * pack owns those shapes, and low-score model guesses on them are
 * version strings and counters, not addresses. Dates and emails were
 * selected slightly above the decode threshold (iteration D3b). */
export const DEFAULT_CATEGORY_THRESHOLDS: Readonly<Partial<Record<string, number>>> = {
  private_ip: 0.5,
  private_mac: 0.5,
  private_date: 0.125,
  private_email: 0.075,
};

/** Default secondary threshold applied AFTER ML + recognizer merge.
 * `0` means "do not drop anything beyond what decode + per-label
 * thresholds already filtered" — high-confidence recognizers should
 * always pass and ML spans already cleared `DEFAULT_DECODE_THRESHOLD`.
 * Override via `NullPiiConfig.threshold` / `categoryThresholds`. */
export const DEFAULT_POST_FILTER_THRESHOLD = 0;

/** IoU threshold used by `dedupeOverlappingSpans` when reconciling
 * ML + recognizer spans. Two spans with IoU at or above this are
 * treated as duplicates; higher-scoring one wins. */
export const DEFAULT_DEDUPE_IOU = 0.5;

/** Most characters one detection pass reads, in UTF-16 code units. It
 * bounds the work of every pass: the model windows, normalisation, and
 * the recognizer pack, whose patterns are all linear-time (bounded
 * quantifiers, `test/recognizers-linear.test.ts`). Normalised text can be
 * longer than the input (transliteration), and the recognizers scan it
 * whole. `sanitize()` reads a longer text in overlapping windows of at
 * most this size (`segments.ts`) and masks it once. */
export const MAX_INPUT_CHARS = 1_000_000;

/** Overlap between two windows of a text longer than `MAX_INPUT_CHARS`:
 * a value shorter than this that crosses a window's end lies whole in the
 * next window. Longer than any address, and than a PEM key block (an
 * OpenPGP export with many subkeys or a photo can exceed it; such a block
 * crossing a window's end is left to the model). A longer value
 * with no whitespace (an encoded blob) is kept whole another way: the
 * next window starts where its run starts (`segments.ts`). */
export const SEGMENT_OVERLAP_CHARS = 32_768;
