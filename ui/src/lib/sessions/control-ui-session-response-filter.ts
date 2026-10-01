import type { GatewayHelloOk } from "../../api/gateway-connect-plan.ts";
import {
  filterControlUiSessionResponse,
  readHiddenSessionKeyPrefixes,
} from "./control-ui-display-filter.ts";

/** Applies the hidden session rows rule to one connection's responses until it is an admin. */
export class ControlUiSessionResponseFilter {
  private readonly hiddenSessionKeyPrefixes = readHiddenSessionKeyPrefixes();
  private canAdmin = false;

  /** The granted scopes of the current connection decide; a closed one grants nothing. */
  observeHello(hello: GatewayHelloOk | null): void {
    this.canAdmin = hello?.auth?.scopes?.includes("operator.admin") ?? false;
  }

  filter<T>(method: string, result: T): T {
    return filterControlUiSessionResponse(
      method,
      result,
      this.hiddenSessionKeyPrefixes,
      this.canAdmin,
    );
  }
}
