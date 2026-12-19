import { expect, it, vi } from "vitest";
import { validateUsersCreateResult } from "../../../packages/gateway-protocol/src/index.js";
import { GATEWAY_OWNER_PROFILE_ID } from "../../../packages/gateway-protocol/src/schema/users.js";
import { executeSqliteQuerySync } from "../../infra/kysely-sync.js";
import {
  openOpenClawStateDatabase,
  runOpenClawStateWriteTransaction,
} from "../../state/openclaw-state-db.js";
import {
  ensureCanonicalUserProfileForEmail,
  ensureCanonicalUserProfileForTailscaleIdentity,
  mergeCanonicalUserProfiles,
} from "../../state/user-profile-writes.js";
import { setUserProfileEmailBinding, userProfilesDb } from "../../state/user-profiles-internal.js";
import { ensureGatewayOwnerProfile } from "../../state/user-profiles.js";
import { withOpenClawTestState } from "../../test-utils/openclaw-test-state.js";
import { handleGatewayRequest } from "../server-methods.js";
import {
  createContext,
  createOperatorClient,
} from "../server-plugin-in-process-dispatch.test-support.js";
import type { RespondFn } from "./types.js";
import { usersHandlers } from "./users.js";

type CreateResult = {
  profile: { id: string; displayName: string | null; emails: string[]; role?: string };
  created: boolean;
};

function gateway() {
  const context = createContext();
  context.broadcast = vi.fn();
  const dispatch = async (params: unknown, scopes = ["operator.admin"]) => {
    const respond = vi.fn<RespondFn>();
    await handleGatewayRequest({
      req: { type: "req", id: "users.create", method: "users.create", params },
      context,
      respond,
      client: createOperatorClient({ profileId: GATEWAY_OWNER_PROFILE_ID, scopes }),
      isWebchatConnect: () => false,
      extraHandlers: usersHandlers,
    });
    expect(respond).toHaveBeenCalledTimes(1);
    return respond.mock.calls[0]!;
  };
  return { context, dispatch };
}

function emailOwner(email: string): string | undefined {
  const { db } = openOpenClawStateDatabase();
  return executeSqliteQuerySync(
    db,
    userProfilesDb(db)
      .selectFrom("user_profile_emails")
      .select("profile_id")
      .where("email", "=", email),
  ).rows[0]?.profile_id;
}

function profileCount(): number {
  const { db } = openOpenClawStateDatabase();
  return executeSqliteQuerySync(db, userProfilesDb(db).selectFrom("user_profiles").select("id"))
    .rows.length;
}

const state = { scenario: "minimal", prepareProfileCatalog: true } as const;

it("creates the profile a later login with that email resolves to", async () => {
  await withOpenClawTestState(state, async () => {
    const rpc = gateway();
    const before = profileCount();
    const response = await rpc.dispatch({ email: "Ada.Lovelace@Example.test" });
    expect(response[0], JSON.stringify(response[2])).toBe(true);
    expect(validateUsersCreateResult(response[1])).toBe(true);
    const { profile, created } = response[1] as CreateResult;
    expect(created).toBe(true);
    expect(profile).toMatchObject({
      displayName: "ada.lovelace",
      emails: ["ada.lovelace@example.test"],
    });
    expect(profile.role).toBeUndefined();
    expect(profileCount()).toBe(before + 1);
    expect(emailOwner("ada.lovelace@example.test")).toBe(profile.id);
    expect(rpc.context.broadcast).toHaveBeenCalledWith(
      "chat.metadata.changed",
      {},
      { dropIfSlow: true },
    );

    const repeat = await rpc.dispatch({
      email: "ada.lovelace@example.test",
      displayName: "Renamed",
    });
    expect(repeat[0], JSON.stringify(repeat[2])).toBe(true);
    expect(repeat[1]).toMatchObject({
      profile: { id: profile.id, displayName: "ada.lovelace" },
      created: false,
    });
    expect(validateUsersCreateResult(repeat[1])).toBe(true);

    expect((await ensureCanonicalUserProfileForEmail(" ADA.LOVELACE@example.test ")).id).toBe(
      profile.id,
    );
    const tailscale = await ensureCanonicalUserProfileForTailscaleIdentity({
      login: "Ada.Lovelace@example.test",
      name: "Tailscale Name",
    });
    expect(tailscale).toMatchObject({ id: profile.id, displayName: "ada.lovelace" });
    expect(profileCount()).toBe(before + 1);
  });
});

it("applies a display name only when it creates the profile", async () => {
  await withOpenClawTestState(state, async () => {
    const rpc = gateway();
    const response = await rpc.dispatch({ email: "grace@example.test", displayName: " Grace " });
    expect(response[0], JSON.stringify(response[2])).toBe(true);
    expect(response[1]).toMatchObject({
      profile: { displayName: "Grace", emails: ["grace@example.test"] },
      created: true,
    });
    const id = (response[1] as CreateResult).profile.id;
    const tailscale = await ensureCanonicalUserProfileForTailscaleIdentity({
      login: "grace@example.test",
      name: "Grace Hopper",
    });
    expect(tailscale).toMatchObject({ id, displayName: "Grace" });

    const existing = await ensureCanonicalUserProfileForEmail("linus@example.test");
    const unchanged = await rpc.dispatch({ email: "LINUS@example.test", displayName: "Other" });
    expect(unchanged[1]).toMatchObject({
      profile: { id: existing.id, displayName: "linus" },
      created: false,
    });
  });
});

it("follows profile merges to the surviving profile", async () => {
  await withOpenClawTestState(state, async () => {
    const rpc = gateway();
    const source = await ensureCanonicalUserProfileForEmail("old@example.test");
    const target = await ensureCanonicalUserProfileForEmail("new@example.test");
    await mergeCanonicalUserProfiles(source.id, target.id);
    const response = await rpc.dispatch({ email: "old@example.test" });
    expect(response[1]).toMatchObject({ profile: { id: target.id }, created: false });
    expect(rpc.context.broadcast).not.toHaveBeenCalled();
  });
});

it("refuses non-administrators, invalid emails, and the shared owner", async () => {
  await withOpenClawTestState(state, async () => {
    const rpc = gateway();
    const before = profileCount();
    const denied = await rpc.dispatch({ email: "person@example.test" }, [
      "operator.read",
      "operator.write",
    ]);
    expect(denied).toEqual([false, undefined, expect.objectContaining({ code: "FORBIDDEN" })]);
    expect(emailOwner("person@example.test")).toBeUndefined();

    for (const email of [
      "",
      "not-an-email",
      "person@localhost",
      "per son@example.test",
      " person@example.test",
      "a@b@example.test",
      "@example.test",
      "person@example.",
    ]) {
      const invalid = await rpc.dispatch({ email });
      expect(invalid, email).toEqual([
        false,
        undefined,
        expect.objectContaining({ code: "INVALID_REQUEST" }),
      ]);
    }
    const unknownField = await rpc.dispatch({ email: "person@example.test", role: "admin" });
    expect(unknownField[2]).toMatchObject({ code: "INVALID_REQUEST" });
    expect(profileCount()).toBe(before);

    ensureGatewayOwnerProfile(null);
    runOpenClawStateWriteTransaction(({ db }) => {
      setUserProfileEmailBinding(db, "owner@example.test", GATEWAY_OWNER_PROFILE_ID, Date.now());
    });
    const owner = await rpc.dispatch({ email: "owner@example.test" });
    expect(owner).toEqual([false, undefined, expect.objectContaining({ code: "INVALID_REQUEST" })]);
    expect(emailOwner("owner@example.test")).toBe(GATEWAY_OWNER_PROFILE_ID);
  });
});
