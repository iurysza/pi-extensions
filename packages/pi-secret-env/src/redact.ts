/** One key can have several live values, e.g. a stale one in the environment and a new one on disk. */
export type SecretMap = Readonly<Record<string, string | readonly string[]>>;

const MASK = "[REDACTED]";
const MIN_VALUE_LENGTH = 6;

const SECRET_NAME =
  /((?:^|_)(API_KEY|TOKEN|SECRET|PASSWORD|ACCESS_KEY|PRIVATE_KEY|COOKIE|CREDENTIAL)|^CURSOR_SESSION|^TALKTO_|^JIRA_|^TYPESAFE_)/i;

// A whole quoted value, or everything up to the next whitespace.
const ASSIGNED_VALUE = String.raw`(?:\$?"[^"\n]*"\S*|\$?'[^'\n]*'\S*|\S+)`;

// The lookbehind pins each match to the start of a name, which keeps long
// uppercase runs from backtracking quadratically.
const SECRET_ASSIGNMENT = new RegExp(
  String.raw`(?<![A-Z0-9_])([A-Z0-9_]*(?:API_KEY|TOKEN|SECRET|PASSWORD|ACCESS_KEY|PRIVATE_KEY|CREDENTIAL|_COOKIE)[A-Z0-9_]*|(?:CURSOR_SESSION|TALKTO_|JIRA_|TYPESAFE_)[A-Z0-9_]*)=` +
    ASSIGNED_VALUE,
  "g",
);
const URL_CREDENTIAL =
  /([?&](?:token|api_key|apikey|key|secret|auth|password|access_token)=)[^&\s"'<>]+/gi;
const BEARER = /\b(Bearer[ \t]+)([A-Za-z0-9._~+/=-]{8,})/gi;

export function isSecretName(name: string): boolean {
  return SECRET_NAME.test(name);
}

/** Pick secret-shaped variables. Never mutates `env`. */
export function collectSecretEnv(env: NodeJS.ProcessEnv): Record<string, string> {
  const found: Record<string, string> = {};
  for (const [key, value] of Object.entries(env)) {
    if (!value || !isSecretName(key)) continue;
    // `..._MAX_OUTPUT_TOKENS=128000` is a limit. Masking it would eat ordinary numbers.
    if (/_TOKENS$/i.test(key) && /^\d+$/.test(value)) continue;
    found[key] = value;
  }
  return found;
}

export function mergeSecrets(...sources: SecretMap[]): SecretMap {
  const merged = new Map<string, Set<string>>();
  for (const source of sources) {
    for (const [key, values] of Object.entries(source)) {
      const known = merged.get(key) ?? new Set<string>();
      for (const value of [values].flat()) known.add(value);
      merged.set(key, known);
    }
  }
  return Object.fromEntries([...merged].map(([key, values]) => [key, [...values]]));
}

const escapeRegExp = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/** The raw value plus the forms it takes inside JSON strings and URLs. */
function encodings(value: string): string[] {
  const forms = [value, JSON.stringify(value).slice(1, -1)];
  try {
    forms.push(encodeURIComponent(value));
  } catch {
    // lone surrogates cannot be URL-encoded
  }
  return forms;
}

function alternation(items: Iterable<string>): string {
  // Longest first, so a secret that contains another is masked whole.
  return [...new Set(items)].sort((a, b) => b.length - a.length).map(escapeRegExp).join("|");
}

function looksLikeToken(text: string): boolean {
  // Leaves prose such as "Bearer authentication" alone.
  return text.length >= 20 || /[^A-Za-z.]/.test(text);
}

export function createRedactor(secrets: SecretMap): (text: string) => string {
  const values = Object.values(secrets)
    .flat()
    .map((value) => value.trim())
    .filter((value) => value.length >= MIN_VALUE_LENGTH);
  const valueSource = alternation(values.flatMap(encodings));
  const keySource = alternation(Object.keys(secrets).filter(Boolean));
  const knownValue = valueSource ? new RegExp(valueSource, "g") : undefined;
  const knownAssignment = keySource
    ? new RegExp(`(?<![A-Za-z0-9_])(${keySource})=${ASSIGNED_VALUE}`, "g")
    : undefined;

  return (text) => {
    let out = text;
    if (knownValue) out = out.replace(knownValue, MASK);
    if (knownAssignment) out = out.replace(knownAssignment, `$1=${MASK}`);
    return out
      .replace(URL_CREDENTIAL, `$1${MASK}`)
      .replace(SECRET_ASSIGNMENT, `$1=${MASK}`)
      .replace(BEARER, (match, scheme, token) =>
        looksLikeToken(token) ? `${scheme}${MASK}` : match,
      );
  };
}

export function redactSecrets(text: string, secrets: SecretMap): string {
  return createRedactor(secrets)(text);
}
