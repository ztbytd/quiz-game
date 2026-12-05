import { randomBytes, scryptSync, timingSafeEqual } from "node:crypto";

export function passwordHash(password: string) {
  const salt = randomBytes(16).toString("hex");
  return `${salt}:${scryptSync(password, salt, 64).toString("hex")}`;
}

export function passwordMatches(password: string, stored: string) {
  const [salt, digest, extra] = stored.split(":");
  if (extra || !salt || !digest || !/^[0-9a-f]{128}$/i.test(digest))
    return false;
  return timingSafeEqual(
    scryptSync(password, salt, 64),
    Buffer.from(digest, "hex"),
  );
}
