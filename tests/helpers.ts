export async function signedRequest(body: string, secret = "signing-secret", timestamp = String(Math.floor(Date.now() / 1000))) {
  const key = await crypto.subtle.importKey("raw", new TextEncoder().encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const sig = Array.from(new Uint8Array(await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(`v0:${timestamp}:${body}`))), b => b.toString(16).padStart(2, "0")).join("");
  return new Request("https://bot.example/slack/events", { method: "POST", headers: { "x-slack-request-timestamp": timestamp, "x-slack-signature": `v0=${sig}` }, body });
}

export const identity = { SLACK_TEAM_ID: "T1", SLACK_APP_ID: "A1", SLACK_BOT_USER_ID: "UBOT", SLACK_SIGNING_SECRET: "signing-secret", SLACK_BOT_TOKEN: "test-token" };
