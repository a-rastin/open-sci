import { createHash, createHmac, randomBytes, timingSafeEqual } from "node:crypto";

type ManagerAccount = {
  name: string;
  password: string;
  totpSecret: string;
};

type ManagerDashboardOptions = {
  managers: ManagerAccount[];
  now: () => Date;
};

const BASE32_ALPHABET = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";

const decodeBase32 = (input: string): Buffer => {
  const cleaned = input.toUpperCase().replace(/=+$/, "");
  let bits = 0;
  let value = 0;
  const bytes: number[] = [];
  for (const char of cleaned) {
    const index = BASE32_ALPHABET.indexOf(char);
    if (index === -1) {
      continue;
    }
    value = (value << 5) | index;
    bits += 5;
    if (bits >= 8) {
      bits -= 8;
      bytes.push((value >>> bits) & 0xff);
    }
  }
  return Buffer.from(bytes);
};

const generateTotp = (secret: string, timeMs: number): string => {
  const counter = Math.floor(timeMs / 1000 / 30);
  const key = decodeBase32(secret);
  const message = Buffer.alloc(8);
  message.writeBigUInt64BE(BigInt(counter));
  const digest = createHmac("sha1", key).update(message).digest();
  const offset = digest[digest.length - 1] & 0x0f;
  const code =
    ((digest[offset] & 0x7f) << 24) |
    ((digest[offset + 1] & 0xff) << 16) |
    ((digest[offset + 2] & 0xff) << 8) |
    (digest[offset + 3] & 0xff);
  return String(code % 1_000_000).padStart(6, "0");
};

const safeEqual = (left: string, right: string): boolean => {
  const leftDigest = createHash("sha256").update(left).digest();
  const rightDigest = createHash("sha256").update(right).digest();
  return timingSafeEqual(leftDigest, rightDigest);
};

export const createManagerDashboard = ({ managers, now }: ManagerDashboardOptions) => {
  const sessions = new Map<string, string>();

  return async (request: Request): Promise<Response> => {
    const url = new URL(request.url);
    if (request.method !== "POST" || url.pathname !== "/managers/sign-in") {
      return new Response(null, { status: 404 });
    }

    let name = "";
    let password = "";
    let totp = "";
    try {
      const form = await request.formData();
      name = String(form.get("name") ?? "");
      password = String(form.get("password") ?? "");
      totp = String(form.get("totp") ?? "");
    } catch {
      return new Response(null, { status: 400 });
    }

    const manager = managers.find((candidate) => candidate.name === name);
    const passwordMatches = manager ? safeEqual(password, manager.password) : false;
    const totpMatches = manager ? safeEqual(totp, generateTotp(manager.totpSecret, now().getTime())) : false;

    if (!manager || !passwordMatches || !totpMatches) {
      return new Response(null, { status: 401 });
    }

    const token = randomBytes(32).toString("base64url");
    sessions.set(token, manager.name);
    return new Response(null, {
      status: 204,
      headers: {
        "set-cookie": `manager_session=${token}; Path=/; HttpOnly; Secure; SameSite=Lax`,
      },
    });
  };
};
