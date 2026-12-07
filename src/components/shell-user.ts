import type { SessionUserDto } from "@/contracts";

/** Display-safe projection of the verified session passed to client components (no IDs, hashes or tokens). */
export type ShellUser = Pick<SessionUserDto, "displayName" | "email" | "role" | "readOnly">;

export function toShellUser(user: SessionUserDto): ShellUser {
  return { displayName: user.displayName, email: user.email, role: user.role, readOnly: user.readOnly };
}
