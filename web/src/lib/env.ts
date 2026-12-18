export type UnsupportedReason = 'insecure_context' | 'in_app_browser' | 'no_webrtc' | 'old_browser';
export interface EnvCheck { ok: boolean; reason?: UnsupportedReason; /** e.g. "Instagram" */ app?: string; browser: BrowserName }
export type BrowserName = 'chrome' | 'safari' | 'firefox' | 'edge' | 'other';

export interface EnvInput {
  userAgent: string;
  isSecureContext: boolean;
  hasGetUserMedia: boolean;
  hasRTCPeerConnection: boolean;
}

// In-app browsers (WebViews) routinely block getUserMedia or silently fail on WebRTC.
const IN_APP: Array<[RegExp, string]> = [
  [/Instagram/i, 'Instagram'], [/FBAN|FBAV|FB_IAB|FBIOS/i, 'Facebook'], [/\bLine\//i, 'LINE'], [/Snapchat/i, 'Snapchat'],
  [/TikTok|musical_ly|BytedanceWebview/i, 'TikTok'], [/MicroMessenger/i, 'WeChat'], [/Twitter/i, 'Twitter'],
  [/LinkedInApp/i, 'LinkedIn'], [/Pinterest/i, 'Pinterest'], [/WhatsApp/i, 'WhatsApp'], [/Telegram/i, 'Telegram'],
];

export function detectBrowser(ua: string): BrowserName {
  if (/Edg(e|A|iOS)?\//.test(ua)) return 'edge';
  if (/Firefox\/|FxiOS\//.test(ua)) return 'firefox';
  if (/Chrome\/|CriOS\//.test(ua)) return 'chrome';
  if (/Safari\//.test(ua)) return 'safari';
  return 'other';
}

export function checkEnvironment(i: EnvInput): EnvCheck {
  const ua = i.userAgent;
  const browser = detectBrowser(ua);

  // 1) Named in-app browsers first: the fix ("open in Chrome/Safari") differs from the other failures.
  for (const [re, app] of IN_APP) if (re.test(ua)) return { ok: false, reason: 'in_app_browser', app, browser };
  // 2) Generic WebViews: Android adds "; wv)", iOS WebViews have AppleWebKit + Mobile but no "Safari/" token.
  if (/; wv\)/.test(ua) || (/(iPhone|iPad|iPod)/.test(ua) && /AppleWebKit/.test(ua) && !/Safari\//.test(ua))) {
    return { ok: false, reason: 'in_app_browser', browser };
  }
  // 3) getUserMedia only exists in secure contexts (https or localhost).
  if (!i.isSecureContext) return { ok: false, reason: 'insecure_context', browser };
  // 4) WebRTC present? Old Safari (<14.1) has no usable getUserMedia/RTCPeerConnection combo for LiveKit.
  if (!i.hasGetUserMedia || !i.hasRTCPeerConnection) return { ok: false, reason: 'no_webrtc', browser };
  const sv = /Version\/(\d+)(?:\.(\d+))?.*Safari\//.exec(ua);
  if (sv && browser === 'safari' && (Number(sv[1]) < 14 || (Number(sv[1]) === 14 && Number(sv[2] ?? 0) < 1))) return { ok: false, reason: 'old_browser', browser };
  return { ok: true, browser };
}

export function readEnvironment(): EnvCheck {
  return checkEnvironment({
    userAgent: navigator.userAgent,
    isSecureContext: window.isSecureContext,
    hasGetUserMedia: !!navigator.mediaDevices?.getUserMedia,
    hasRTCPeerConnection: typeof RTCPeerConnection !== 'undefined',
  });
}
