// SPDX-License-Identifier: Apache-2.0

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

export const DEFAULT_BACKEND: BackendName = 'auto';

/** fp16 on CUDA when the model ships it, fp32 otherwise (`model-variant.ts`). */
export const DEFAULT_VARIANT: ModelVariant = 'auto';

export const TOKENIZER_FILE = 'tokenizer.json';

export const MODEL_FILES = {
  fp32: 'model.onnx',
  fp16: 'model_fp16.onnx',
} as const;

export const CHECKSUM_SUFFIX = '.sha256';

export const CACHE_DIR_NAME = 'nullpii';
export const CACHE_MODELS_SUBDIR = 'models';

export const DEFAULT_MODEL_REPO = 'lBroth/nullpii';
/** Must name a commit, never a branch: `release.yml` refuses to publish otherwise. */
export const DEFAULT_MODEL_REVISION = '5dd3c7991483c3b1bccb68beba53890d24cbd2d3';
/** Files with another hash are refused, so whoever controls the HF repository
 * cannot change what runs (docs/WEIGHTS_PROVENANCE.md). */
export const DEFAULT_MODEL_SHA256: Readonly<Record<string, string>> = {
  'model.onnx': '58b6d795693fc3e79f465134a8e5acd4fa58799c6d614f1b795df24d4253313a',
  'model_fp16.onnx': '900b2b025915ca437515aa4154ee51467ab47805e67e6d883df37d69c1ae2065',
  'tokenizer.json': 'c5b8041501fcdee792b9b112dd592861f04391a24633a73fd9f05aaaf6e8eff1',
  'gliner_config.json': 'dec8f0f8a2d78af7d7c5553cf7144abc9bf06774170d9ebca6b831db6e542790',
  'tokenizer_config.json': 'c12b7b3bab6cd638f70b203daf1438bf7fedbeab4728a1e155728af9a5a55687',
};

/** Scheme, `://` and user name up to its `:`; the name may hold `?` and `#` (`ftp://u#1:pw@h`). */
const USERINFO_BEFORE_PASSWORD =
  '(?<=\\b[A-Za-z][A-Za-z0-9+.\\-]{1,30}:\\/\\/[^\\s:/@"\'<>{}]{0,128}:)';
/** A backslash that does not open a literal `\n`, `\r` or `\t`. */
const NOT_ESCAPED_BLANK = '\\\\(?![rnt])';
/** A host (name, IPv4 or bracketed IPv6) and port, then whatever ends an authority or the
 * markup around it. */
const USERINFO_HOST =
  '@(?:[A-Za-z0-9][A-Za-z0-9._-]{0,252}|\\[[0-9A-Fa-f:.]{2,45}\\])(?::\\d{1,5})?(?=[\\s/?#"\'<>{}()\\[\\]|&\\\\,;]|$)';
/** A host then a port, scp-like path (`host:repo`) or query: after `@` it ends the userinfo. */
const USERINFO_HOST_THEN_MORE = '[A-Za-z0-9][A-Za-z0-9._-]{0,252}(?::|\\?[\\w.%-]{0,64}=)';
/** First reading: up to the last `@` before a host, across `@`, `?`, `#` (`p@ss#1@db`), never
 * taking a host and what follows it (`pw@db,user=bob@corp.example`, `pw@db?to=a@b.example`). */
const USERINFO_PASSWORD_TO_HOST = `(?:[^\\s/"'<>{}\\\\,;@]|@(?!${USERINFO_HOST_THEN_MORE})|${NOT_ESCAPED_BLANK}){1,256}(?=${USERINFO_HOST})`;
/** Second reading, when the first finds no host: up to the first `@` (`p,ss@db`, `p\nass@db`). */
const USERINFO_PASSWORD_TO_FIRST_AT = `[^\\s/@"'<>{}]{1,256}(?=@[A-Za-z0-9\\[])`;
// Every quantifier is bounded so the scan stays linear.
const URL_USERINFO_PASSWORD_PATTERN = new RegExp(
  `${USERINFO_BEFORE_PASSWORD}(?:${USERINFO_PASSWORD_TO_HOST}|${USERINFO_PASSWORD_TO_FIRST_AT})`,
  'g',
);
const USERINFO_PASSWORD_TO_FIRST_AT_AT = new RegExp(USERINFO_PASSWORD_TO_FIRST_AT, 'y');

/** The password the pattern read or, when that is no literal (`pw@your_key_here`), the reading up
 * to the first `@`, so the wider 0.6.0 reading never unmasks what the older one masked. */
function userinfoPasswordSpan(m: RegExpExecArray, text: string): RecognizerSpan | null {
  if (userinfoPasswordLiteral(m[0])) return { start: m.index, end: m.index + m[0].length };
  USERINFO_PASSWORD_TO_FIRST_AT_AT.lastIndex = m.index;
  const first = USERINFO_PASSWORD_TO_FIRST_AT_AT.exec(text)?.[0];
  if (first === undefined || first === m[0] || !userinfoPasswordLiteral(first)) return null;
  return { start: m.index, end: m.index + first.length };
}

/** Fixed-shape recognizers, run after the model. Order is irrelevant: overlaps are deduplicated. */
// The secret and token patterns below are adapted from gitleaks' default
// rules (https://github.com/gitleaks/gitleaks, MIT, Copyright (c) 2019
// Zachary Rice); see NOTICE.
export const DEFAULT_RECOGNIZERS: readonly Recognizer[] = [
  // Only http(s) and www.: bare domain.tld is too FP-prone.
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

  {
    id: 'core:aws-access-key',
    pattern: /\b(?:A3T[A-Z0-9]|AKIA|ASIA|ABIA|ACCA)[A-Z2-7]{16}\b/g,
    label: 'secret',
    confidence: 0.99,
  },
  {
    id: 'core:aws-bedrock',
    pattern: /\bABSK[A-Za-z0-9+/]{109,269}={0,2}/g,
    label: 'secret',
    confidence: 0.99,
  },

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

  {
    id: 'core:stripe-key',
    pattern: /\bsk_(?:live|test)_[A-Za-z0-9]{24,255}\b/g,
    label: 'secret',
    confidence: 0.99,
  },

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

  // The body never crosses five dashes, so a truncated block cannot swallow later text and the scan
  // stays linear. The base64 run keeps prose that only names the markers readable.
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
  // A block with only one marker in the text (truncated paste, window starting inside it).
  {
    id: 'core:pem-private-key-partial',
    pattern:
      /-----(BEGIN|END) ((?:(?:RSA|DSA|EC|OPENSSH|ENCRYPTED|TSS2|PGP) )?PRIVATE KEY(?: BLOCK)?)-----/g,
    label: 'secret',
    confidence: 0.99,
    span: partialPemKeySpan,
  },
  // Unsecured (RFC 7519 §6) or truncated JWTs, which `core:jwt` misses.
  {
    id: 'core:jwt-unsigned',
    pattern: /\beyJ[A-Za-z0-9_\-]{8,2048}\.eyJ[A-Za-z0-9_\-]{8,2048}(?:\.[A-Za-z0-9_\-]{0,2048})?/g,
    label: 'secret',
    confidence: 0.95,
  },

  {
    id: 'core:basic-auth',
    pattern: /(?<=\bBasic[ \t]{1,4})[A-Za-z0-9+/]{6,512}={0,2}(?![A-Za-z0-9+/=])/gi,
    label: 'secret',
    confidence: 0.95,
    validate: basicCredentialsValid,
  },
  // A letter and a digit are required so a plain word after `Bearer` stays readable.
  {
    id: 'core:bearer-token',
    pattern: /(?<=\bBearer[ \t]{1,4})[A-Za-z0-9._~+/\-]{16,4096}={0,2}(?![A-Za-z0-9._~+/=\-])/gi,
    label: 'secret',
    confidence: 0.95,
    validate: hasLetterAndDigit,
  },
  // Masks the password only, any scheme; references and stand-ins (`${DB_PASSWORD}`, `****`) stay.
  {
    id: 'core:url-userinfo-password',
    pattern: URL_USERINFO_PASSWORD_PATTERN,
    label: 'secret',
    confidence: 0.95,
    span: userinfoPasswordSpan,
  },
  // A base64 `.dockerconfigjson` / `~/.docker/config.json`, which holds each registry's `auth`.
  {
    id: 'core:docker-config-auth',
    pattern: DOCKER_CONFIG_AUTH_PATTERN,
    label: 'secret',
    confidence: 0.99,
    span: dockerConfigSpan,
  },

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
  {
    id: 'core:symmetric-key-field',
    pattern: SYMMETRIC_KEY_FIELD_PATTERN,
    label: 'secret',
    confidence: 0.95,
    span: symmetricKeyFieldSpan,
  },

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

  // `\s?` between groups also matches the NBSP / U+202F separators of PDF text.
  {
    id: 'core:iban',
    pattern: /\b[A-Z]{2}\d{2}\s?[A-Z0-9]{1,4}(?:\s?\d{4}){2,5}(?:\s?\d{1,4})?\b/g,
    label: 'account_number',
    confidence: 0.95,
    validate: iban97Valid,
  },
  // No 12-digit cards: Luhn-passing 12-digit runs are mostly phones and ids, a measured FP source.
  {
    id: 'core:credit-card',
    pattern: /\b(?:\d[ \-.]?){13,19}\b/g,
    label: 'account_number',
    confidence: 0.95,
    validate: luhnValid,
  },
  { id: 'core:ssn', pattern: /\b\d{3}-\d{2}-\d{4}\b/g, label: 'account_number', confidence: 0.9 },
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
  {
    id: 'core:mac',
    pattern: /(?<![:0-9A-Fa-f])[0-9A-Fa-f]{2}(?::[0-9A-Fa-f]{2}){5}(?![:0-9A-Fa-f])/g,
    label: 'private_mac',
    confidence: 0.85,
    validate: macAddressNonReserved,
  },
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
  {
    id: 'core:cf-italy',
    // Omocodic letters (L–V) may stand in for digits; any case.
    pattern:
      /\b[A-Z]{6}[\dLMNPQRSTUV]{2}[A-EHLMPRST][\dLMNPQRSTUV]{2}[A-Z][\dLMNPQRSTUV]{3}[A-Z]\b/gi,
    label: 'account_number',
    confidence: 0.99,
    validate: codiceFiscaleValid,
  },
  // Context required: a bare `\d{11}` passed the checksum on ~10% of random 11-digit runs.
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

  // Anchored: free-form 40-char base64 strings are too common to flag.
  {
    id: 'core:aws-secret-key-hinted',
    pattern: /aws_secret_access_key\s*[:=]\s*([A-Za-z0-9/+=]{40})/gi,
    label: 'secret',
    confidence: 0.95,
  },
  {
    id: 'core:azure-connection-string',
    pattern: /AccountKey=[A-Za-z0-9+/=]{40,}/g,
    label: 'secret',
    confidence: 0.99,
  },
  {
    id: 'core:stripe-live-key',
    pattern: /\bsk_live_[A-Za-z0-9]{24,}\b/g,
    label: 'secret',
    confidence: 0.99,
  },
  {
    id: 'core:phone-international',
    pattern: /\+\d{1,3}[\s\-.]?\(?\d{1,4}\)?[\s\-.]?\d{2,4}[\s\-.]?\d{3,8}/g,
    label: 'private_phone',
    confidence: 0.85,
  },
  {
    id: 'core:phone-it-domestic',
    pattern: /\b(?:tel|telefono|phone|cell|cellulare|mobile)[\s:.]+(0\d{1,2}[\s\-.]?\d{6,9})\b/gi,
    label: 'private_phone',
    confidence: 0.85,
  },
  {
    id: 'core:phone-fr-domestic',
    pattern: /\b(?:tel|t[eé]l[eé]phone|portable|mobile|gsm)[\s:.]+(0[1-9](?:[\s\-.]?\d{2}){4})\b/gi,
    label: 'private_phone',
    confidence: 0.85,
  },
  {
    id: 'core:phone-es-domestic',
    pattern:
      /\b(?:tel|tel[eé]fono|m[oó]vil|cell|cellular|phone)[\s:.]+([6-9]\d{2}[\s\-.]?\d{3}[\s\-.]?\d{2}[\s\-.]?\d{2})\b/gi,
    label: 'private_phone',
    confidence: 0.85,
  },

  // Passports, driver licences and plates without a fixed shape need a keyword before them: bare,
  // these shapes collide with SKUs, serials and booking refs (US passport alone: ~14% precision).
  {
    id: 'core:passport-us-context',
    pattern: /(?<=\bpassport(?:\s{0,3}(?:no|number|nbr|#))?[\s:.]{1,8})[A-HJ-NPR-Z]\d{8}\b/gi,
    label: 'private_passport',
    confidence: 0.97,
  },
  {
    id: 'core:passport-it-context',
    pattern: /(?<=\b(?:passaporto|passport)[\s:.n°]{1,8})[A-Z]{2}\d{7}\b/gi,
    label: 'private_passport',
    confidence: 0.97,
  },
  {
    id: 'core:passport-uk-context',
    pattern: /(?<=\bpassport(?:\s{0,3}(?:no|number))?[\s:.#]{1,8})\d{9}\b/gi,
    label: 'private_passport',
    confidence: 0.95,
  },
  {
    id: 'core:passport-de-context',
    pattern: /(?<=\b(?:passnummer|reisepass|passport)[\s:.#]{1,8})[CFGRPT][0-9A-Z]{9}\b/gi,
    label: 'private_passport',
    confidence: 0.95,
  },
  {
    id: 'core:passport-fr-context',
    pattern: /(?<=\b(?:passeport|passport)[\s:.n°]{1,8})[0-9]{2}[A-Z]{2}[0-9]{5}\b/gi,
    label: 'private_passport',
    confidence: 0.95,
  },
  {
    id: 'core:passport-es-context',
    pattern: /(?<=\b(?:pasaporte|passport)[\s:.n°#]{1,8})[A-Z]{3}\d{6}\b/gi,
    label: 'private_passport',
    confidence: 0.95,
  },
  {
    id: 'core:passport-generic-context',
    pattern:
      /(?<=\b(?:passport|passeport|passaporto|passnummer|reisepass|pasaporte|paszport|paspoort)[\s:.n°#-]{1,8})[A-Z0-9]{6,12}\b/gi,
    label: 'private_passport',
    confidence: 0.9,
  },

  {
    id: 'core:driver-license-generic-context',
    pattern:
      /(?<=\b(?:driver(?:'s|s)?\s{0,3}(?:lic(?:ence|ense)|dl)|dln|dl#|patente|permis(?:\s{0,3}de\s{0,3}conduire)?|f[üu]hrerschein|carnet\s{0,3}de\s{0,3}conducir|rijbewijs|cnh|c[aá]rt[ae]\s{0,3}de\s{0,3}condu[çc][ãa]o)[\s:.#]{1,8})[A-Z0-9][A-Z0-9\-]{4,18}[A-Z0-9]\b/gi,
    label: 'private_driver_license',
    confidence: 0.95,
  },
  {
    id: 'core:driver-license-ca-context',
    pattern: /(?<=\b(?:DL|driver\s{0,3}license)[\s:.#]{1,8})[A-Z]\d{7}\b/gi,
    label: 'private_driver_license',
    confidence: 0.95,
  },
  {
    id: 'core:driver-license-ny-context',
    pattern: /(?<=\b(?:NY\s{0,3}DL|driver\s{0,3}license)[\s:.#]{1,8})(?:\d{9}|[A-Z]\d{18})\b/gi,
    label: 'private_driver_license',
    confidence: 0.95,
  },
  {
    id: 'core:driver-license-it-context',
    pattern:
      /(?<=\b(?:patente(?:\s{0,3}di\s{0,3}guida)?|n\.?\s{0,3}patente)[\s:.#]{1,8})[A-Z]{1,2}\d{7}[A-Z]\b/gi,
    label: 'private_driver_license',
    confidence: 0.95,
  },

  {
    id: 'core:vin',
    pattern: /\b[A-HJ-NPR-Z0-9]{17}\b/g,
    label: 'private_vehicle_id',
    confidence: 0.9,
    validate: vinValid,
  },
  {
    id: 'core:plate-it',
    pattern: /\b[A-Z]{2}\s?\d{3}\s?[A-Z]{2}\b/g,
    label: 'private_vehicle_id',
    confidence: 0.85,
  },
  {
    id: 'core:plate-fr',
    pattern: /\b[A-Z]{2}-\d{3}-[A-Z]{2}\b/g,
    label: 'private_vehicle_id',
    confidence: 0.9,
  },
  {
    id: 'core:plate-de',
    pattern: /\b[A-Z]{1,3}-[A-Z]{1,2}\s?\d{1,4}\b/g,
    label: 'private_vehicle_id',
    confidence: 0.85,
  },
  {
    id: 'core:plate-uk',
    pattern: /\b[A-Z]{2}\d{2}\s?[A-Z]{3}\b/g,
    label: 'private_vehicle_id',
    confidence: 0.85,
  },
  {
    id: 'core:plate-es',
    pattern: /\b\d{4}\s?[BCDFGHJKLMNPRSTVWXYZ]{3}\b/g,
    label: 'private_vehicle_id',
    confidence: 0.85,
  },
  {
    id: 'core:plate-us-context',
    pattern:
      /(?<=\b(?:license\s{0,3}plate|plate(?:\s{0,3}number)?|tag)[\s:.#]{1,8})[A-Z0-9\-]{3,8}\b/gi,
    label: 'private_vehicle_id',
    confidence: 0.9,
  },

  // A lone decimal in [-180, 180] is too common to flag; a pair or a keyword is required.
  {
    id: 'core:geo-latlon-decimal',
    pattern: /-?\d{1,3}\.\d{2,8}\s*,\s*-?\d{1,3}\.\d{2,8}/g,
    label: 'private_geolocation',
    confidence: 0.9,
    validate: latLonPairInRange,
  },
  {
    id: 'core:geo-dms',
    pattern: /\d{1,3}°\s?\d{1,2}['′]\s?\d{1,2}(?:\.\d+)?["″]?\s?[NSEW]/g,
    label: 'private_geolocation',
    confidence: 0.95,
  },
  {
    id: 'core:geo-context',
    pattern:
      /(?<=\b(?:lat(?:itude)?|lon(?:gitude)?|lng|gps|coord(?:inate)?s?)[\s:=]{1,8})-?\d{1,3}\.\d{2,8}\b/gi,
    label: 'private_geolocation',
    confidence: 0.9,
  },

  {
    id: 'core:mbi-us',
    pattern: /\b[1-9][AC-HJ-NP-Z]\d[AC-HJ-NP-Z0-9]\d[AC-HJ-NP-Z]\d[AC-HJ-NP-Z]{2}\d{2}\b/g,
    label: 'account_number',
    confidence: 0.95,
  },
  {
    id: 'core:medicare-hic-legacy',
    pattern: /\b\d{3}-?\d{2}-?\d{4}[A-Z]{1,2}\b/g,
    label: 'account_number',
    confidence: 0.9,
  },
  {
    // Bare 10 digits collide with phones and ids, and `luhnValid` needs 13+: context only.
    id: 'core:npi-us-context',
    pattern: /(?<=\b(?:npi|provider(?:\s{0,3}(?:id|number|#))?)[\s:.#]{1,8})\d{10}\b/gi,
    label: 'account_number',
    confidence: 0.9,
  },
  {
    id: 'core:insurance-policy-context',
    pattern:
      /(?<=\b(?:policy(?:\s{0,3}(?:no|number|#))?|member(?:\s{0,3}id)?|subscriber(?:\s{0,3}id)?|group(?:\s{0,3}(?:no|#))?)[\s:.#]{1,8})[A-Z0-9][A-Z0-9\-]{5,18}[A-Z0-9]\b/gi,
    label: 'account_number',
    confidence: 0.9,
  },
  {
    id: 'core:certificate-context',
    pattern:
      /(?<=\b(?:cert(?:ificate)?(?:\s{0,3}(?:no|number|#))?|licen[cs]e(?:\s{0,3}(?:no|number|#))?(?!\s{0,8}plate)|registration(?:\s{0,3}(?:no|#))?)[\s:.#]{1,8})[A-Z0-9][A-Z0-9\-]{4,18}[A-Z0-9]\b/gi,
    label: 'account_number',
    confidence: 0.85,
  },
  {
    id: 'core:device-serial-context',
    pattern:
      /(?<=\b(?:s\/?n|serial(?:\s{0,3}(?:no|number|#))?|imei|udid|device\s{0,3}id)[\s:.#]{1,8})[A-Z0-9][A-Z0-9\-]{6,30}[A-Z0-9]\b/gi,
    label: 'account_number',
    confidence: 0.85,
  },
  {
    // Bare 15-digit Luhn runs show up in transaction ids and barcodes.
    id: 'core:imei-context',
    pattern: /(?<=\b(?:imei|device(?:\s{0,3}(?:id|imei|#))?)[\s:.#]{1,8})\d{15}\b/gi,
    label: 'account_number',
    confidence: 0.95,
    validate: luhnValid,
  },
];

/** How much of a clean URL on each host stays readable; unlisted hosts are masked. `*.` covers
 * the domain and its subdomains. Vendors with customer consoles on a subdomain are listed
 * exactly. */
export const DEFAULT_URL_RELEASES: Readonly<Record<string, UrlRelease>> = {
  // Loopback only, so an agent can `curl` its own dev server; no private-network address.
  localhost: 'full',
  '127.0.0.1': 'full',
  '[::1]': 'full',
  '0.0.0.0': 'full',
  // Paths can name private repos, but masking them cost 0.04 char-F2 on the tuning set.
  '*.github.com': 'full',
  '*.githubusercontent.com': 'full',
  '*.gitlab.com': 'full',
  '*.bitbucket.org': 'full',
  '*.codeberg.org': 'full',
  '*.sourceforge.net': 'full',
  '*.huggingface.co': 'full',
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
  '*.stackoverflow.com': 'full',
  '*.stackexchange.com': 'full',
  '*.serverfault.com': 'full',
  '*.superuser.com': 'full',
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

export const CONFIG_DIR_NAME = 'nullpii';
export const CONFIG_FILE_NAME = 'config.json';

/** Largest config file accepted: the policy is a few hundred bytes. */
export const MAX_CONFIG_FILE_BYTES = 64 * 1024;

/** Left readable by default: they identify no one alone and an agent needs them. Dates too, since
 * the model cannot tell a birth date from a deadline. */
export const DEFAULT_DISABLED_CATEGORIES: readonly PiiCategory[] = [
  'private_organization',
  'private_occupation',
  'private_demographic',
  'private_sensitive',
  'private_title',
  'private_date',
];

/** Local file tools only: tools that send data elsewhere, and every shell tool whatever this list
 * says, keep the placeholders (SECURITY.md). */
export const DEFAULT_RESTORE_TOOLS: readonly string[] = [
  'Read',
  'Edit',
  'MultiEdit',
  'Write',
  'NotebookEdit',
  'Grep',
  'Glob',
  'apply_patch',
];

export const DEFAULT_BOUNDARY_REFINE = true;

export const BOUNDARY_REFINE_TRIM_CHARS = ' \t\n\r,.;:!?"\'()[]{}<>';

/** Not GLiNER's usual 0.5: a missed character leaks while an extra one only costs context.
 * Selected by char-level F2 on the tuning heldouts (`packages/eval/METHOD.md`). */
export const DEFAULT_DECODE_THRESHOLD = 0.05;

/** IP and MAC keep 0.5: recognizers own those shapes, and low-score model guesses there are
 * version strings and counters. Dates and emails were tuned on the heldouts. */
export const DEFAULT_CATEGORY_THRESHOLDS: Readonly<Partial<Record<string, number>>> = {
  private_ip: 0.5,
  private_mac: 0.5,
  private_date: 0.125,
  private_email: 0.075,
};

/** Applied after the ML and recognizer merge; 0 drops nothing beyond the decode thresholds. */
export const DEFAULT_POST_FILTER_THRESHOLD = 0;

export const DEFAULT_DEDUPE_IOU = 0.5;

/** Most UTF-16 code units one detection pass reads; longer text is read in overlapping windows
 * (`segments.ts`). */
export const MAX_INPUT_CHARS = 1_000_000;

/** Any value shorter than this that crosses a window's end lies whole in the next window; it
 * exceeds any address and most PEM blocks. */
export const SEGMENT_OVERLAP_CHARS = 32_768;
