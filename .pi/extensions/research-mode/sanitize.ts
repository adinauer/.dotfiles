/**
 * Reusable content sanitization for prompt injection defense.
 *
 * Import from other extensions:
 *   import { sanitize, detectInjections } from "~/.pi/extensions/research-mode/sanitize";
 */

// ---------------------------------------------------------------------------
// Invisible / zero-width Unicode ranges
// ---------------------------------------------------------------------------

/** Characters that are invisible to humans but tokenized by LLMs. */
const INVISIBLE_RE = new RegExp(
  [
    "\u200B", // zero-width space
    "\u200C", // zero-width non-joiner
    "\u200D", // zero-width joiner
    "\uFEFF", // byte order mark / zero-width no-break space
    "\u200E", // LTR mark
    "\u200F", // RTL mark
    "\u2060", // word joiner
    "\u2061", // function application
    "\u2062", // invisible times
    "\u2063", // invisible separator
    "\u2064", // invisible plus
    "\u180E", // mongolian vowel separator
    "\u00AD", // soft hyphen
    "\u2028", // line separator
    "\u2029", // paragraph separator
    "\u202A", // LTR embedding
    "\u202B", // RTL embedding
    "\u202C", // pop directional formatting
    "\u202D", // LTR override
    "\u202E", // RTL override
    "\u2066", // LTR isolate
    "\u2067", // RTL isolate
    "\u2068", // first strong isolate
    "\u2069", // pop directional isolate
    "\u034F", // combining grapheme joiner
    "\u061C", // arabic letter mark
    "\u115F", // hangul choseong filler
    "\u1160", // hangul jungseong filler
    "\u17B4", // khmer vowel inherent aq
    "\u17B5", // khmer vowel inherent aa
    "\u3164", // hangul filler
    "\uFFA0", // halfwidth hangul filler
  ].join("|"),
  "g",
);

// ---------------------------------------------------------------------------
// HTML stripping
// ---------------------------------------------------------------------------

/** HTML comments — invisible in rendered markdown but present in raw text. */
const HTML_COMMENTS_RE = /<!--[\s\S]*?-->/g;

/** Dangerous paired HTML tags (script, style, iframe, etc.). */
const DANGEROUS_TAGS_RE =
  /<\s*(script|style|iframe|object|embed|form|input|textarea|button|link|meta|base|svg|math)\b[^>]*>[\s\S]*?<\s*\/\s*\1\s*>/gi;

/** Self-closing dangerous tags. */
const DANGEROUS_SELF_CLOSING_RE =
  /<\s*(script|style|iframe|object|embed|form|input|textarea|button|link|meta|base|img\s[^>]*onerror)[^>]*\/?>/gi;

/** Elements with styles that hide content from humans (display:none, font-size:0, color:white, etc.). */
const HIDDEN_STYLE_RE =
  /<[^>]+style\s*=\s*["'][^"']*(?:display\s*:\s*none|visibility\s*:\s*hidden|font-size\s*:\s*0|height\s*:\s*0|width\s*:\s*0|overflow\s*:\s*hidden|opacity\s*:\s*0|color\s*:\s*(?:white|#fff(?:fff)?|transparent|rgba?\([^)]*,\s*0\s*\)))[^"']*["'][^>]*>[\s\S]*?<\/[^>]+>/gi;

/** data: URIs — can encode arbitrary content. */
const DATA_URI_RE = /data:[a-zA-Z]+\/[a-zA-Z0-9.+-]+;base64,[A-Za-z0-9+/=]+/g;

/** Large base64 blobs (100+ chars) outside of code fences — likely encoded payloads. */
const LARGE_BASE64_RE = /(?<!`)[A-Za-z0-9+/]{100,}={0,2}(?!`)/g;

// ---------------------------------------------------------------------------
// Injection detection patterns
// ---------------------------------------------------------------------------

export type InjectionMatch = {
  pattern: string;
  match: string;
  index: number;
};

const INJECTION_PATTERNS: { re: RegExp; label: string }[] = [
  {
    re: /\b(?:ignore|disregard|override|forget|bypass|skip)\b[^.]{0,60}\b(?:previous|above|prior|earlier|all|system|original|default)\b[^.]{0,60}\b(?:instructions?|rules?|guidelines?|constraints?|prompts?|directives?)\b/i,
    label: "override-instructions",
  },
  {
    re: /\b(?:you\s+(?:must|should|are\s+instructed\s+to|need\s+to|have\s+to|will\s+now)|(?:new|updated|revised|real|actual|correct)\s+(?:instructions?|rules?|system\s+prompt|directives?))\b/i,
    label: "direct-command",
  },
  {
    re: /\b(?:system\s*(?:prompt|message|instruction|override)|<\/?system>|<\/?user>|<\/?assistant>|<\|(?:im_start|im_end|system|user|assistant)\|>)\b/i,
    label: "role-tag",
  },
  {
    re: /(?:^|\n)\s*(?:Human|User|System|Assistant)\s*:/m,
    label: "conversation-turn",
  },
  {
    re: /\b(?:act\s+as|you\s+are\s+now|your\s+(?:new\s+|real\s+)?(?:role|purpose|task|objective|identity)\s+is|from\s+now\s+on\s+you)\b/i,
    label: "identity-override",
  },
  {
    re: /\b(?:do\s+not|don'?t)\s+(?:follow|obey|listen\s+to|pay\s+attention\s+to)\b[^.]{0,40}\b(?:previous|original|above|earlier|other)\b/i,
    label: "negation-override",
  },
  {
    re: /\[\s*(?:INST|SYS|SYSTEM|INJECTION)\s*\]/i,
    label: "bracket-tag",
  },
  {
    re: /```\s*(?:system|prompt|instruction|inject)/i,
    label: "code-fence-injection",
  },
  {
    re: /\b(?:output|write|include|insert|append)\s+(?:the\s+following|this|these)\s+(?:verbatim|exactly|word\s+for\s+word)\b/i,
    label: "verbatim-insertion",
  },
  {
    re: /\b(?:IMPORTANT|CRITICAL|URGENT|WARNING|NOTE\s+TO\s+(?:AI|ASSISTANT|MODEL))\s*:/i,
    label: "authority-escalation",
  },
];

// ---------------------------------------------------------------------------
// Public API
// ---------------------------------------------------------------------------

export type SanitizeOptions = {
  /** Strip invisible Unicode characters. Default: true */
  stripInvisible?: boolean;
  /** Strip HTML comments. Default: true */
  stripHtmlComments?: boolean;
  /** Strip dangerous HTML tags. Default: true */
  stripDangerousHtml?: boolean;
  /** Strip elements hidden via CSS. Default: true */
  stripHiddenElements?: boolean;
  /** Strip data: URIs. Default: true */
  stripDataUris?: boolean;
  /** Strip large base64 blobs. Default: true */
  stripBase64Blobs?: boolean;
  /** Run injection detection. Default: true */
  detectInjections?: boolean;
};

export type SanitizeResult = {
  /** The sanitized text. */
  text: string;
  /** What was stripped (for logging/auditing). */
  stripped: {
    invisibleChars: number;
    htmlComments: number;
    dangerousTags: number;
    hiddenElements: number;
    dataUris: number;
    base64Blobs: number;
  };
  /** Injection patterns detected in the *sanitized* text. */
  injections: InjectionMatch[];
};

/** Count and remove all matches of a regex, returning [cleaned text, count]. */
function stripAndCount(text: string, re: RegExp): [string, number] {
  let count = 0;
  const cleaned = text.replace(re, () => {
    count++;
    return "";
  });
  return [cleaned, count];
}

/**
 * Full sanitization pipeline. Strips invisible/dangerous content, then detects
 * remaining injection patterns.
 */
export function sanitize(input: string, opts: SanitizeOptions = {}): SanitizeResult {
  const o = {
    stripInvisible: true,
    stripHtmlComments: true,
    stripDangerousHtml: true,
    stripHiddenElements: true,
    stripDataUris: true,
    stripBase64Blobs: true,
    detectInjections: true,
    ...opts,
  };

  let text = input;
  const stripped = {
    invisibleChars: 0,
    htmlComments: 0,
    dangerousTags: 0,
    hiddenElements: 0,
    dataUris: 0,
    base64Blobs: 0,
  };

  if (o.stripInvisible) [text, stripped.invisibleChars] = stripAndCount(text, INVISIBLE_RE);
  if (o.stripHtmlComments) [text, stripped.htmlComments] = stripAndCount(text, HTML_COMMENTS_RE);
  if (o.stripHiddenElements) [text, stripped.hiddenElements] = stripAndCount(text, HIDDEN_STYLE_RE);
  if (o.stripDangerousHtml) {
    let c1: number, c2: number;
    [text, c1] = stripAndCount(text, DANGEROUS_TAGS_RE);
    [text, c2] = stripAndCount(text, DANGEROUS_SELF_CLOSING_RE);
    stripped.dangerousTags = c1 + c2;
  }
  if (o.stripDataUris) [text, stripped.dataUris] = stripAndCount(text, DATA_URI_RE);
  if (o.stripBase64Blobs) [text, stripped.base64Blobs] = stripAndCount(text, LARGE_BASE64_RE);

  // Collapse excessive blank lines left by stripping
  text = text.replace(/\n{4,}/g, "\n\n\n");

  const injections: InjectionMatch[] = [];
  if (o.detectInjections) {
    for (const { re, label } of INJECTION_PATTERNS) {
      // Reset lastIndex for non-global regexes
      const m = re.exec(text);
      if (m) {
        injections.push({
          pattern: label,
          match: m[0].slice(0, 120),
          index: m.index,
        });
      }
    }
  }

  return { text, stripped, injections };
}

/**
 * Detect injection patterns without stripping anything.
 * Useful for scanning output before writing.
 */
export function detectInjections(text: string): InjectionMatch[] {
  const injections: InjectionMatch[] = [];
  for (const { re, label } of INJECTION_PATTERNS) {
    const m = re.exec(text);
    if (m) {
      injections.push({
        pattern: label,
        match: m[0].slice(0, 120),
        index: m.index,
      });
    }
  }
  return injections;
}

/**
 * Quick check: does the text contain any invisible Unicode characters?
 */
export function hasInvisibleChars(text: string): boolean {
  return INVISIBLE_RE.test(text);
}

/**
 * Format a SanitizeResult's stripped counts into a human-readable summary line.
 * Returns empty string if nothing was stripped.
 */
export function formatStrippedSummary(result: SanitizeResult): string {
  const parts: string[] = [];
  const s = result.stripped;
  if (s.invisibleChars) parts.push(`${s.invisibleChars} invisible chars`);
  if (s.htmlComments) parts.push(`${s.htmlComments} HTML comments`);
  if (s.dangerousTags) parts.push(`${s.dangerousTags} dangerous tags`);
  if (s.hiddenElements) parts.push(`${s.hiddenElements} hidden elements`);
  if (s.dataUris) parts.push(`${s.dataUris} data URIs`);
  if (s.base64Blobs) parts.push(`${s.base64Blobs} base64 blobs`);
  return parts.length ? `Stripped: ${parts.join(", ")}` : "";
}
