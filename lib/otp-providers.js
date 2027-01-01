import { fetchEmails } from "./gmail.js";

// Snapdeal's OTP mail has changed wording before, so the code is found with
// ordered patterns (strongest anchor first) after stripping numbers that would
// otherwise fool the fallback: validity windows, years, phone numbers.
// Mirrors @trackvid/automation-core/platforms/snapdeal/common/getOtp.
//
// The strongest anchor: "OTP is 123456", "OTP: 123456" and the seller panel's
// "(OTP) is: 2 9 8 3" (digits may be spaced out). It runs before the noise is
// stripped, so a 4-digit code that looks like a year (2012) survives. The
// lookahead keeps a following "5 minutes" from being read as another digit.
const SNAPDEAL_ANCHORED =
  /\bOTP\b\s*\)?\s*(?:is\s*:?|:)\s*(\d{4,8}|\d(?:\s+\d){3,7})\b(?!\s*(?:minutes?|mins?|hours?|hrs?|days?|seconds?|secs?)\b)/i;

const SNAPDEAL_PATTERNS = [
  /\bcode\s*(?:is|:)\s*(\d{4,8})\b/i,
  /\b(?:is|:)\s*(\d{6})\b/,
  /\b(\d{6})\b/,
];

const SNAPDEAL_NOISE = [
  /\b\d+\s*(?:minutes?|mins?|hours?|hrs?|days?|seconds?|secs?)\b/gi,
  /\b(?:19|20)\d{2}\b/g,
  /\+?\d{2,4}[-\s]?\d{6,}/g,
];

function snapdealCodeIn(body) {
  let text = String(body || "");
  const anchored = text.match(SNAPDEAL_ANCHORED);
  if (anchored) return anchored[1].replace(/\s+/g, "");
  for (const pattern of SNAPDEAL_NOISE) text = text.replace(pattern, " ");
  for (const pattern of SNAPDEAL_PATTERNS) {
    const match = text.match(pattern);
    if (match) return match[1];
  }
  return null;
}

// AJIO (Reliance Retail SSO) mails the code when a seller account is asked to
// "Verify your identity" after the password. The mail reads "Your OTP Code
// 704662 Expires in 10 minutes", and the template letter-spaces the digits, so
// a text rendering can come out as "7 0 4 6 6 2": the anchored patterns accept
// single spaces between digits and the match is collapsed before the shape
// check. Mirrors @trackvid/automation-core/platforms/ajio/common/getOtp.
const AJIO_PATTERNS = [
  /\bOTP\s*Code\s*:?\s*(\d(?: ?\d){3,7})\b/i,
  /\bOTP\s*(?:is|:)\s*(\d(?: ?\d){3,7})\b/i,
  /\bcode\s*(?:is|:)\s*(\d{4,8})\b/i,
  /\b(\d{6})\b/,
];

const OTP_SHAPE = /^\d{4,8}$/;

function ajioCodeIn(body) {
  let text = String(body || "");
  // Same noise as Snapdeal: validity windows, years, phone numbers.
  for (const pattern of SNAPDEAL_NOISE) text = text.replace(pattern, " ");
  for (const pattern of AJIO_PATTERNS) {
    const match = text.match(pattern);
    const code = match ? match[1].replace(/\s+/g, "") : null;
    if (code && OTP_SHAPE.test(code)) return code;
  }
  return null;
}

// Flipkart sends two mails. The Seller Hub one carries the code in its subject
// ("841441 is your Seller Hub login OTP"); its body spaces the digits out.
// Mirrors @trackvid/automation-core/platforms/flipkart/common/getOtp.
function flipkartCodeIn(msg) {
  const match =
    String(msg.subject || "").match(/\b(\d{4,8})\s+is your Seller Hub login OTP\b/i) ||
    `${msg.text || ""}\n${msg.html || ""}`.match(/Your OTP:\s*(\d{4,8})/i);
  return match ? match[1] : null;
}

// The HTML part, as text: tags and entities out so the patterns see what a
// person would read, not style attributes or tracking URLs.
function htmlToText(html) {
  return String(html || "")
    .replace(/<(style|script)[^>]*>[\s\S]*?<\/\1>/gi, " ")
    .replace(/<[^>]+>/g, " ")
    .replace(/&nbsp;/gi, " ")
    .replace(/&amp;/gi, "&")
    .replace(/\s+/g, " ");
}

const PROVIDERS = {
  flipkart: {
    label: "Flipkart",
    // Two mails are in use; the newest one across both wins.
    mails: [
      {
        sender: "noreply@rmo.flipkart.com",
        subject: "is your verification code for secure access",
      },
      // Seller Hub login, seen 2027-01.
      {
        sender: "noreply@rmo.flipkart.com",
        subject: "is your Seller Hub login OTP",
      },
    ],
    extract: flipkartCodeIn,
  },
  tatacliq: {
    label: "Tata Cliq",
    sender: "sp.alerts@tataunistore.com",
    subject: "One Time Password (OTP) for your LOGIN on Seller Portal",
    regex: /Seller Portal is\s+(\d{4,8})/i,
  },
  snapdeal: {
    label: "Snapdeal",
    // Two mails are in use; the newest one across both wins. Senders are the
    // From address, not the reply-to.
    mails: [
      {
        sender: "snapdeal@sdseller.co.in",
        subject: "Snapdeal(OTP) - Your OTP details!",
      },
      // Seller panel login, seen 2026-12.
      {
        sender: "snapdeal.updates@snapdeal.com",
        subject: "Your Snapdeal Seller Panel Login OTP",
      },
    ],
    extract: (msg) => snapdealCodeIn(msg.text) || snapdealCodeIn(htmlToText(msg.html)),
  },
  ajio: {
    label: "AJIO",
    // "Reliance Retail Seller Central", seen on a real challenge (2026-10).
    sender: "no-reply_sellercentral@ril.com",
    subject: "OTP AUTHENTICATION",
    extract: (msg) => ajioCodeIn(msg.text) || ajioCodeIn(htmlToText(msg.html)),
  },
};

export function isSupportedPlatform(platform) {
  return Object.prototype.hasOwnProperty.call(PROVIDERS, platform);
}

export async function getLatestOtp(platform, email) {
  const provider = PROVIDERS[platform];
  if (!provider) throw new Error(`Unsupported platform: ${platform}`);
  if (!email) throw new Error("Missing email address");

  const mails = provider.mails || [provider];
  const found = await Promise.all(
    mails.map(({ sender, subject }) =>
      fetchEmails({ from: sender, to: email, subject, limit: 1 })
    )
  );
  const results = found
    .flat()
    .sort((a, b) => new Date(b.date || 0) - new Date(a.date || 0));

  if (results.length === 0) return { otp: null, message: null };

  let otp = null;
  if (provider.extract) {
    otp = provider.extract(results[0]);
  } else {
    const body = (results[0].text || "") + "\n" + (results[0].html || "");
    const match = body.match(provider.regex);
    otp = match ? match[1] : null;
  }
  return {
    otp,
    message: {
      from: results[0].from,
      subject: results[0].subject,
      date: results[0].date,
    },
  };
}
