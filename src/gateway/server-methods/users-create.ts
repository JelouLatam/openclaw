import {
  ErrorCodes,
  errorShape,
  validateUsersCreateParams,
} from "../../../packages/gateway-protocol/src/index.js";
import { formatErrorMessage } from "../../infra/errors.js";
import { createCanonicalUserProfileForEmail } from "../../state/user-profile-writes.js";
import { UserProfileMergeError, UserProfileOwnerError } from "../../state/user-profiles-schema.js";
import { UserProfileNotFoundError } from "../../state/user-profiles.js";
import { broadcastChatMetadataChanged } from "../server-chat-metadata-lifecycle.js";
import type { GatewayRequestHandlers } from "./types.js";
import { prepareUserProfileAdministration } from "./users-profile-access.js";
import { defineValidatedGatewayMethod } from "./validation.js";

function createProfileError(error: unknown) {
  if (
    error instanceof UserProfileNotFoundError ||
    error instanceof UserProfileOwnerError ||
    error instanceof UserProfileMergeError
  ) {
    return errorShape(ErrorCodes.INVALID_REQUEST, error.message);
  }
  return errorShape(ErrorCodes.UNAVAILABLE, formatErrorMessage(error));
}

/** Administration pre-creates the profile a later email sign-in resolves to. */
export const usersCreateHandlers: GatewayRequestHandlers = {
  "users.create": defineValidatedGatewayMethod(
    "users.create",
    validateUsersCreateParams,
    async (options) => {
      const { context, params, respond } = options;
      const assertCurrent = await prepareUserProfileAdministration(options);
      const result = await createCanonicalUserProfileForEmail(
        params.email,
        params.displayName ?? null,
        { assertCurrent },
      );
      assertCurrent();
      if (result.created) {
        broadcastChatMetadataChanged(context);
      }
      respond(true, result);
    },
    createProfileError,
  ),
};
