import { describe, expect, test } from "bun:test";
import { run, PILOT_PATH } from "./livecam_agent.ts";

const env = { LIVECAM_CAMERA_AGENT_TOKEN: "agent-testing-restricted-token-000" };

describe("scoped camera tool", () => {
  test("pose, set, nudge and aim send only the scoped credential, JSON, and route", async () => {
    for (const [argv, payload] of [
      [["pose"], undefined],
      [["set", "--x=4", "--y=80", "--z=-3", "--yaw=180"], {op:"set",x:4,y:80,z:-3,yaw:180}],
      [["nudge", "--dx=0.5", "--dpitch=-4"], {op:"nudge",dx:0.5,dpitch:-4}],
      [["aim", "--x=4", "--y=81.6", "--z=-1"], {op:"aim",target:[4,81.6,-1]}],
    ] as const) {
      const emit: string[] = [];
      const pretend = (async (url: string, init: RequestInit) => {
        expect(url).toBe("http://127.0.0.1:8765" + PILOT_PATH);
        expect(new Headers(init.headers).get("authorization")).toBe("Bearer " + env.LIVECAM_CAMERA_AGENT_TOKEN);
        expect(init.redirect).toBe("error");
        expect(init.method).toBe(payload ? "POST" : "GET");
        expect(init.body).toBe(payload ? JSON.stringify(payload) : undefined);
        return Response.json({ok:true,pose:{x:4,y:80,z:-3,yaw:180,pitch:0}});
      }) as typeof fetch;
      expect(await run([...argv], {...env,LIVECAM_TOKEN:"owner-secret"}, pretend, line => emit.push(line))).toBe(0);
      expect(JSON.parse(emit[0]!).ok).toBe(true);
    }
  });

  test("remote URL, reverse proxy redirects, owner-only flags and implicit tokens are refused", async () => {
    const lines: string[] = [];
    const forbiddenFetch = (() => { throw new Error("must not send"); }) as unknown as typeof fetch;
    for (const argv of [
      ["--base-url", "https://example.invalid", "pose"],
      ["--base-url", "http://localhost:8765/", "pose"],
      ["--base-url", "http://127.0.0.1:8765/else", "pose"],
      ["--base-url", "http://127.0.0.1@192.0.2.1:8765/", "pose"],
      ["--base-url", "http://192.0.2.1", "pose"],
      ["pose", "--player", "Other"],
      ["pose", "--token", "another-token"],
      ["nudge"],
      ["tick-rate", "--rate", "10"],
    ]) expect(await run(argv, env, forbiddenFetch, line => lines.push(line))).toBe(2);
    expect(await run(["pose"], {LIVECAM_TOKEN:"owner-token-only-should-never-be-used"}, forbiddenFetch, line => lines.push(line))).toBe(2);
    expect(lines.every(line => JSON.parse(line).code === "usage")).toBe(true);
  });

  test("writes a machine-readable busy reply and exits nonzero", async () => {
    const lines: string[] = [];
    const pretend = (async () => Response.json({code:"camera_busy",error:"already moving"}, {status:409})) as unknown as typeof fetch;
    expect(await run(["pose"], env, pretend, line => lines.push(line))).toBe(1);
    expect(lines.map(line=>JSON.parse(line))).toEqual([{ok:false,status:409,code:"camera_busy",error:"already moving"}]);
  });
});
