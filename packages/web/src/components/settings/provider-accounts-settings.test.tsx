// @vitest-environment jsdom
/// <reference types="@testing-library/jest-dom" />

import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import * as matchers from "@testing-library/jest-dom/matchers";
import { toast } from "sonner";
import type {
  ModelProviderAccountDefault,
  ModelProviderAccountListItem,
} from "@open-inspect/shared/types/provider-accounts";
import { ProviderAccountsSettings } from "./provider-accounts-settings";
import { CHATGPT_DEVICE_AUTHORIZATION_SETTINGS_URL } from "./provider-device-authorization-dialog";
import { ANTHROPIC_CREDENTIAL_ROTATION_WARNING } from "./provider-authorization-code-dialog";

expect.extend(matchers);
afterEach(cleanup);

const refresh = vi.fn();
const runAction = vi.fn();
const setDefault = vi.fn();
const clearDefault = vi.fn();
const startAuthorization = vi.fn();
const pollAuthorization = vi.fn();
const cancelAuthorization = vi.fn();
const reconnectAccount = vi.fn();
const connectAccount = vi.fn();
const startAuthorizationCode = vi.fn();
const completeAuthorizationCode = vi.fn();
const cancelAuthorizationCode = vi.fn();
let legacyCredentialsResult: Record<string, unknown>;
const providers = [
  { provider: "openai" as const, displayName: "OpenAI", subscriptionName: "ChatGPT" },
  { provider: "xai" as const, displayName: "xAI", subscriptionName: "SuperGrok" },
  { provider: "anthropic" as const, displayName: "Anthropic", subscriptionName: "Claude" },
];
const account = {
  id: "a".repeat(32),
  provider: "openai" as const,
  displayName: "Team ChatGPT",
  externalAccountId: "acct_public",
  status: "active" as const,
  ownerUserId: "user-1",
  createdBy: "user-1",
  updatedBy: "user-1",
  lastVerifiedAt: null,
  lastUsedAt: null,
  createdAt: 1,
  updatedAt: 1,
  archivedAt: null,
  usable: true,
  manageable: true,
};
const colleagueAccount = {
  ...account,
  id: "1".repeat(32),
  displayName: "Colleague ChatGPT",
  externalAccountId: "acct_colleague",
  ownerUserId: "user-2",
  createdBy: "user-2",
  updatedBy: "user-2",
  usable: false,
};
const claudeAccount = {
  ...account,
  id: "f".repeat(32),
  provider: "anthropic" as const,
  displayName: "Team Claude",
  externalAccountId: null,
};
const authorizationCodeStart = {
  transactionId: "9".repeat(64),
  provider: "anthropic" as const,
  operation: "create" as const,
  authorizationUrl: "https://claude.ai/oauth/authorize?state=abc",
  expiresAt: Date.now() + 60_000,
  expiresInMs: 60_000,
};
let accountsResult: ModelProviderAccountListItem[];
let defaultsResult: ModelProviderAccountDefault[];
let allowedPermissions: Set<string> | null;

vi.mock("@/hooks/use-current-user-authorization", () => ({
  useCurrentUserAuthorization: () => ({
    hasPermission: (permission: string) =>
      allowedPermissions === null || allowedPermissions.has(permission),
  }),
}));

vi.mock("@/hooks/use-workspace-administration", () => ({
  useWorkspaceAdministration: () => ({
    members: [
      {
        userId: "user-2",
        displayName: "Colleague Name",
        email: null,
        suspendedAt: null,
        role: { id: "member", key: "member", name: "Member" },
      },
    ],
  }),
}));

vi.mock("@/hooks/use-provider-accounts", () => ({
  useProviderAccounts: () => ({
    providers,
    accounts: accountsResult,
    defaults: defaultsResult,
    loading: false,
    error: undefined,
    refresh,
  }),
  useLegacyProviderCredentials: () => legacyCredentialsResult,
  runProviderAccountAction: (...args: unknown[]) => runAction(...args),
  archiveProviderAccount: vi.fn(),
  connectProviderAccount: (...args: unknown[]) => connectAccount(...args),
  reconnectProviderAccount: (...args: unknown[]) => reconnectAccount(...args),
  renameProviderAccount: vi.fn(),
  setProviderAccountDefault: (...args: unknown[]) => setDefault(...args),
  clearProviderAccountDefault: (...args: unknown[]) => clearDefault(...args),
  startProviderDeviceAuthorization: (...args: unknown[]) => startAuthorization(...args),
  pollProviderDeviceAuthorization: (...args: unknown[]) => pollAuthorization(...args),
  cancelProviderDeviceAuthorization: (...args: unknown[]) => cancelAuthorization(...args),
  startProviderAuthorizationCode: (...args: unknown[]) => startAuthorizationCode(...args),
  completeProviderAuthorizationCode: (...args: unknown[]) => completeAuthorizationCode(...args),
  cancelProviderAuthorizationCode: (...args: unknown[]) => cancelAuthorizationCode(...args),
}));

vi.mock("sonner", () => ({ toast: { success: vi.fn(), error: vi.fn() } }));

beforeAll(() => {
  // Radix Select uses pointer capture, which jsdom lacks.
  Element.prototype.hasPointerCapture = () => false;
  Element.prototype.releasePointerCapture = () => {};
  Element.prototype.scrollIntoView = vi.fn();
});

function openActions(displayName: string) {
  fireEvent.pointerDown(screen.getByRole("button", { name: `More actions for ${displayName}` }), {
    button: 0,
    ctrlKey: false,
  });
}

const openaiDefault = (
  unattendedMode: ModelProviderAccountDefault["unattendedMode"]
): ModelProviderAccountDefault => ({
  provider: "openai",
  providerAccountId: account.id,
  unattendedMode,
  createdAt: 1,
  updatedAt: 1,
});

describe("ProviderAccountsSettings", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    refresh.mockResolvedValue(undefined);
    runAction.mockResolvedValue(undefined);
    setDefault.mockResolvedValue(undefined);
    clearDefault.mockResolvedValue(undefined);
    startAuthorization.mockResolvedValue({
      transactionId: "b".repeat(64),
      provider: "openai",
      operation: "create",
      userCode: "ABCD-EFGH",
      verificationUrl: "https://auth.openai.com/codex/device",
      expiresAt: Date.now() + 60_000,
      expiresInMs: 60_000,
      pollIntervalMs: 10_000,
    });
    pollAuthorization.mockImplementation(() => new Promise(() => undefined));
    cancelAuthorization.mockResolvedValue(undefined);
    reconnectAccount.mockResolvedValue(undefined);
    connectAccount.mockResolvedValue(undefined);
    startAuthorizationCode.mockResolvedValue(authorizationCodeStart);
    completeAuthorizationCode.mockImplementation(() => new Promise(() => undefined));
    cancelAuthorizationCode.mockResolvedValue(undefined);
    accountsResult = [account];
    defaultsResult = [];
    allowedPermissions = null;
    Object.defineProperty(navigator, "clipboard", {
      configurable: true,
      value: { writeText: vi.fn().mockResolvedValue(undefined) },
    });
    legacyCredentialsResult = {
      loading: false,
      legacyKeys: [],
    };
  });

  it("keeps read-only account details visible without management actions", () => {
    allowedPermissions = new Set(["provider_accounts.read"]);
    accountsResult = [{ ...account, manageable: false }];

    render(<ProviderAccountsSettings />);

    expect(screen.getByText("Team ChatGPT")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Connect" })).not.toBeInTheDocument();
    for (const trigger of screen.getAllByRole("combobox", { name: "Default account" })) {
      expect(trigger).toBeDisabled();
    }
    expect(
      screen.queryByRole("button", { name: "More actions for Team ChatGPT" })
    ).not.toBeInTheDocument();
  });

  it("reconnects OpenAI through device authorization with the selected account id", async () => {
    render(<ProviderAccountsSettings />);
    fireEvent.pointerDown(screen.getByRole("button", { name: "More actions for Team ChatGPT" }), {
      button: 0,
      ctrlKey: false,
    });
    fireEvent.click(await screen.findByRole("menuitem", { name: "Reconnect" }));

    expect(
      await screen.findByRole("heading", { name: "Reconnect Team ChatGPT" })
    ).toBeInTheDocument();
    expect(startAuthorization).toHaveBeenCalledWith("openai", {
      operation: "reconnect",
      providerAccountId: account.id,
    });
    expect(screen.queryByLabelText("Refresh token")).not.toBeInTheDocument();
    expect(screen.queryByLabelText("Account ID")).not.toBeInTheDocument();
  });

  it("starts OpenAI add, renders exact external links, and copies the device code", async () => {
    render(<ProviderAccountsSettings />);
    fireEvent.pointerDown(screen.getByRole("button", { name: "Connect" }), {
      button: 0,
      ctrlKey: false,
    });
    fireEvent.click(await screen.findByRole("menuitem", { name: "ChatGPT" }));

    expect(await screen.findByText("ABCD-EFGH")).toBeInTheDocument();
    expect(startAuthorization).toHaveBeenCalledWith("openai", {
      operation: "create",
      displayName: "ChatGPT account",
    });
    expect(screen.queryByLabelText("Refresh token")).not.toBeInTheDocument();
    expect(screen.queryByLabelText("Account ID")).not.toBeInTheDocument();

    const settingsLink = screen.getByRole("link", { name: "Open ChatGPT Settings" });
    const authorizationLink = screen.getByRole("link", { name: "Open Device Authorization" });
    expect(settingsLink).toHaveAttribute("href", CHATGPT_DEVICE_AUTHORIZATION_SETTINGS_URL);
    expect(settingsLink).toHaveAttribute("target", "_blank");
    expect(settingsLink).toHaveAttribute("rel", "noopener noreferrer");
    expect(authorizationLink).toHaveAttribute("href", "https://auth.openai.com/codex/device");
    expect(authorizationLink).toHaveAttribute("target", "_blank");
    expect(authorizationLink).toHaveAttribute("rel", "noopener noreferrer");

    fireEvent.click(screen.getByRole("button", { name: "Copy device code" }));
    await waitFor(() => expect(navigator.clipboard.writeText).toHaveBeenCalledWith("ABCD-EFGH"));
  });

  it("refreshes account state and closes after polling connects", async () => {
    startAuthorization.mockResolvedValue({
      transactionId: "b".repeat(64),
      provider: "openai",
      operation: "create",
      userCode: "ABCD-EFGH",
      verificationUrl: "https://auth.openai.com/codex/device",
      expiresAt: Date.now() + 60_000,
      expiresInMs: 60_000,
      pollIntervalMs: 1,
    });
    pollAuthorization.mockResolvedValue({
      status: "connected",
      account,
      reconnectedExisting: false,
      completedAt: Date.now(),
    });

    render(<ProviderAccountsSettings />);
    fireEvent.pointerDown(screen.getByRole("button", { name: "Connect" }), {
      button: 0,
      ctrlKey: false,
    });
    fireEvent.click(await screen.findByRole("menuitem", { name: "ChatGPT" }));

    await waitFor(() => expect(pollAuthorization).toHaveBeenCalled());
    await waitFor(() => expect(refresh).toHaveBeenCalled());
    await waitFor(() =>
      expect(
        screen.queryByRole("heading", { name: "Connect your ChatGPT account" })
      ).not.toBeInTheDocument()
    );
    expect(toast.success).toHaveBeenCalledWith("ChatGPT account connected");
    expect(cancelAuthorization).not.toHaveBeenCalled();
  });

  it("cancels an unfinished authorization when the dialog closes", async () => {
    render(<ProviderAccountsSettings />);
    fireEvent.pointerDown(screen.getByRole("button", { name: "Connect" }), {
      button: 0,
      ctrlKey: false,
    });
    fireEvent.click(await screen.findByRole("menuitem", { name: "ChatGPT" }));
    await screen.findByText("ABCD-EFGH");
    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));

    await waitFor(() => expect(cancelAuthorization).toHaveBeenCalledWith("openai", "b".repeat(64)));
  });

  it("retry starts a fresh authorization request", async () => {
    startAuthorization
      .mockRejectedValueOnce(new Error("OpenAI is temporarily unavailable"))
      .mockResolvedValueOnce({
        transactionId: "c".repeat(64),
        provider: "openai",
        operation: "create",
        userCode: "FRESH-CODE",
        verificationUrl: "https://auth.openai.com/codex/device",
        expiresAt: Date.now() + 60_000,
        expiresInMs: 60_000,
        pollIntervalMs: 10_000,
      });

    render(<ProviderAccountsSettings />);
    fireEvent.pointerDown(screen.getByRole("button", { name: "Connect" }), {
      button: 0,
      ctrlKey: false,
    });
    fireEvent.click(await screen.findByRole("menuitem", { name: "ChatGPT" }));
    expect(await screen.findByText("OpenAI is temporarily unavailable")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Retry" }));

    expect(await screen.findByText("FRESH-CODE")).toBeInTheDocument();
    expect(startAuthorization).toHaveBeenCalledTimes(2);
  });

  it("does not offer retry for a permanent start conflict", async () => {
    startAuthorization.mockRejectedValue(
      Object.assign(new Error("Provider account is archived"), {
        status: 409,
        retryable: false,
      })
    );

    render(<ProviderAccountsSettings />);
    fireEvent.pointerDown(screen.getByRole("button", { name: "More actions for Team ChatGPT" }), {
      button: 0,
      ctrlKey: false,
    });
    fireEvent.click(await screen.findByRole("menuitem", { name: "Reconnect" }));

    expect(await screen.findByText("Provider account is archived")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Retry" })).not.toBeInTheDocument();
  });

  it("starts SuperGrok device authorization from the provider picker", async () => {
    startAuthorization.mockResolvedValue({
      transactionId: "d".repeat(64),
      provider: "xai",
      operation: "create",
      userCode: "2K5A-5W2T",
      verificationUrl: "https://accounts.x.ai/oauth2/device?user_code=2K5A-5W2T",
      expiresAt: Date.now() + 60_000,
      expiresInMs: 60_000,
      pollIntervalMs: 5_000,
    });
    render(<ProviderAccountsSettings />);

    expect(screen.getByRole("heading", { name: "Your accounts" })).toBeInTheDocument();
    expect(screen.getByText("Team ChatGPT")).toBeInTheDocument();
    expect(screen.getByText("SuperGrok")).toBeInTheDocument();

    fireEvent.pointerDown(screen.getByRole("button", { name: "Connect" }), {
      button: 0,
      ctrlKey: false,
    });
    fireEvent.click(await screen.findByRole("menuitem", { name: "SuperGrok" }));

    expect(
      await screen.findByRole("heading", { name: "Connect your SuperGrok account" })
    ).toBeInTheDocument();
    expect(startAuthorization).toHaveBeenCalledWith("xai", {
      operation: "create",
      displayName: "SuperGrok account",
    });
    expect(screen.queryByLabelText("Refresh token")).not.toBeInTheDocument();
    expect(screen.getByText("2K5A-5W2T")).toBeInTheDocument();
    expect(screen.getByRole("link", { name: "Open Device Authorization" })).toHaveAttribute(
      "href",
      "https://accounts.x.ai/oauth2/device?user_code=2K5A-5W2T"
    );
    expect(screen.getByText("Continue in xAI to finish approval.")).toBeInTheDocument();
  });

  it("keeps manual reconnect available for legacy xAI accounts without an identity", async () => {
    const legacyAccount = {
      ...account,
      id: "e".repeat(32),
      provider: "xai" as const,
      displayName: "Legacy SuperGrok",
      externalAccountId: null,
    };
    accountsResult = [legacyAccount];
    render(<ProviderAccountsSettings />);

    fireEvent.pointerDown(
      screen.getByRole("button", { name: "More actions for Legacy SuperGrok" }),
      { button: 0, ctrlKey: false }
    );
    fireEvent.click(await screen.findByRole("menuitem", { name: "Reconnect" }));
    expect(screen.getByRole("heading", { name: "Reconnect Legacy SuperGrok" })).toBeInTheDocument();
    fireEvent.change(screen.getByLabelText("Refresh token"), { target: { value: "legacy-token" } });
    fireEvent.click(screen.getByRole("button", { name: "Save" }));

    await waitFor(() =>
      expect(reconnectAccount).toHaveBeenCalledWith(legacyAccount.id, {
        provider: "xai",
        refreshToken: "legacy-token",
      })
    );
    expect(startAuthorization).not.toHaveBeenCalled();
  });

  it("starts Claude through the authorization-code dialog from the provider picker", async () => {
    render(<ProviderAccountsSettings />);

    expect(screen.getByText("Claude")).toBeInTheDocument();
    fireEvent.pointerDown(screen.getByRole("button", { name: "Connect" }), {
      button: 0,
      ctrlKey: false,
    });
    fireEvent.click(await screen.findByRole("menuitem", { name: "Claude" }));

    expect(
      await screen.findByRole("heading", { name: "Connect your Claude account" })
    ).toBeInTheDocument();
    expect(startAuthorizationCode).toHaveBeenCalledWith("anthropic", {
      operation: "create",
      displayName: "Claude account",
    });
    expect(startAuthorization).not.toHaveBeenCalled();
    const link = await screen.findByRole("link", { name: "Open Anthropic" });
    expect(link).toHaveAttribute("href", authorizationCodeStart.authorizationUrl);
    expect(link).toHaveAttribute("target", "_blank");
    expect(screen.getByLabelText("Authorization code")).toBeInTheDocument();
    expect(document.body.textContent).not.toMatch(/Claude Code/);
  });

  it("connects a Claude setup token through the direct path", async () => {
    render(<ProviderAccountsSettings />);
    fireEvent.pointerDown(screen.getByRole("button", { name: "Connect" }), {
      button: 0,
      ctrlKey: false,
    });
    fireEvent.click(await screen.findByRole("menuitem", { name: "Claude" }));
    fireEvent.click(await screen.findByRole("button", { name: "Paste a setup token instead" }));
    fireEvent.change(screen.getByLabelText("Setup token"), {
      target: { value: "sk-ant-oat01-token" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Save" }));

    await waitFor(() =>
      expect(connectAccount).toHaveBeenCalledWith({
        provider: "anthropic",
        displayName: "Claude account",
        setupToken: "sk-ant-oat01-token",
      })
    );
    await waitFor(() => expect(refresh).toHaveBeenCalled());
    expect(toast.success).toHaveBeenCalledWith("Claude account connected");
    await waitFor(() =>
      expect(
        screen.queryByRole("heading", { name: "Connect your Claude account" })
      ).not.toBeInTheDocument()
    );
  });

  it("closes the setup token form once the connect succeeds even if the refresh fails", async () => {
    refresh.mockRejectedValueOnce(new Error("Failed to load provider accounts"));
    render(<ProviderAccountsSettings />);
    fireEvent.pointerDown(screen.getByRole("button", { name: "Connect" }), {
      button: 0,
      ctrlKey: false,
    });
    fireEvent.click(await screen.findByRole("menuitem", { name: "Claude" }));
    fireEvent.click(await screen.findByRole("button", { name: "Paste a setup token instead" }));
    fireEvent.change(screen.getByLabelText("Setup token"), {
      target: { value: "sk-ant-oat01-token" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Save" }));

    await waitFor(() =>
      expect(
        screen.queryByRole("heading", { name: "Connect your Claude account" })
      ).not.toBeInTheDocument()
    );
    expect(connectAccount).toHaveBeenCalledTimes(1);
    expect(toast.success).toHaveBeenCalledWith("Claude account connected");
    await waitFor(() =>
      expect(toast.error).toHaveBeenCalledWith(
        "Saved, but the account list could not be refreshed. Reload the page to see it."
      )
    );
  });

  it("reconnects a Claude account with a setup token against the explicit account", async () => {
    accountsResult = [claudeAccount];
    startAuthorizationCode.mockResolvedValue({ ...authorizationCodeStart, operation: "reconnect" });
    render(<ProviderAccountsSettings />);
    fireEvent.pointerDown(screen.getByRole("button", { name: "More actions for Team Claude" }), {
      button: 0,
      ctrlKey: false,
    });
    fireEvent.click(await screen.findByRole("menuitem", { name: "Reconnect" }));

    expect(
      await screen.findByRole("heading", { name: "Reconnect Team Claude" })
    ).toBeInTheDocument();
    expect(screen.getByText(ANTHROPIC_CREDENTIAL_ROTATION_WARNING)).toBeInTheDocument();
    expect(startAuthorizationCode).toHaveBeenCalledWith("anthropic", {
      operation: "reconnect",
      providerAccountId: claudeAccount.id,
    });
    expect(await screen.findByRole("link", { name: "Open Anthropic" })).toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "Paste a setup token instead" }));
    expect(screen.queryByLabelText("Account name")).not.toBeInTheDocument();
    fireEvent.change(screen.getByLabelText("Setup token"), {
      target: { value: "sk-ant-oat01-rotated" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Save" }));

    await waitFor(() =>
      expect(reconnectAccount).toHaveBeenCalledWith(claudeAccount.id, {
        provider: "anthropic",
        setupToken: "sk-ant-oat01-rotated",
      })
    );
  });

  it("hides Verify for Claude accounts and warns before disabling", async () => {
    accountsResult = [claudeAccount];
    render(<ProviderAccountsSettings />);
    fireEvent.pointerDown(screen.getByRole("button", { name: "More actions for Team Claude" }), {
      button: 0,
      ctrlKey: false,
    });

    expect(await screen.findByRole("menuitem", { name: "Reconnect" })).toBeInTheDocument();
    expect(screen.queryByRole("menuitem", { name: "Verify" })).not.toBeInTheDocument();
    expect(screen.queryByRole("menuitem", { name: "Copy account ID" })).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole("menuitem", { name: "Disable" }));

    expect(await screen.findByRole("alertdialog")).toHaveTextContent(
      ANTHROPIC_CREDENTIAL_ROTATION_WARNING
    );
    fireEvent.click(screen.getByRole("button", { name: "Disable" }));
    await waitFor(() => expect(runAction).toHaveBeenCalledWith(claudeAccount.id, "disable"));
  });

  it("keeps the changing countdown outside the live region", async () => {
    render(<ProviderAccountsSettings />);
    fireEvent.pointerDown(screen.getByRole("button", { name: "Connect" }), {
      button: 0,
      ctrlKey: false,
    });
    fireEvent.click(await screen.findByRole("menuitem", { name: "ChatGPT" }));

    expect(await screen.findByText(/expires in/)).toBeInTheDocument();
    const liveRegion = document.querySelector('[aria-live="polite"]');
    expect(liveRegion).toHaveTextContent(
      "Device authorization started. Waiting for authorization."
    );
    expect(liveRegion).not.toHaveTextContent("expires in");
  });

  it("starts every provider without a default, falling back to the API key", () => {
    render(<ProviderAccountsSettings />);

    expect(screen.getByRole("heading", { name: "Your defaults" })).toBeInTheDocument();
    expect(screen.getAllByRole("combobox", { name: "Default account" })).toHaveLength(3);
    for (const trigger of screen.getAllByRole("combobox", { name: "Default account" })) {
      expect(trigger).toHaveTextContent("No default (API key)");
    }
    for (const trigger of screen.getAllByRole("combobox", { name: "Bot sessions" })) {
      expect(trigger).toBeDisabled();
    }
    expect(screen.getAllByTitle("OpenAI")).not.toHaveLength(0);
    expect(screen.getAllByTitle("Grok")).not.toHaveLength(0);
    expect(screen.getAllByTitle("Anthropic")).not.toHaveLength(0);
  });

  it("names the caller's default and its unattended mode", () => {
    defaultsResult = [openaiDefault("provider_account")];
    render(<ProviderAccountsSettings />);

    expect(screen.getAllByRole("combobox", { name: "Default account" })[0]).toHaveTextContent(
      "Team ChatGPT"
    );
    expect(screen.getAllByRole("combobox", { name: "Bot sessions" })[0]).toHaveTextContent(
      "Use my default account"
    );
    expect(screen.getByText("Your default")).toBeInTheDocument();
  });

  it("sets the caller's own default from the defaults section", async () => {
    render(<ProviderAccountsSettings />);

    fireEvent.click(screen.getAllByRole("combobox", { name: "Default account" })[0]);
    fireEvent.click(
      within(screen.getByRole("listbox")).getByRole("option", { name: "Team ChatGPT" })
    );

    await waitFor(() =>
      expect(setDefault).toHaveBeenCalledWith("openai", account.id, "provider_account")
    );
  });

  it("switches bot sessions to the API key", async () => {
    defaultsResult = [openaiDefault("provider_account")];
    render(<ProviderAccountsSettings />);

    fireEvent.click(screen.getAllByRole("combobox", { name: "Bot sessions" })[0]);
    fireEvent.click(
      within(screen.getByRole("listbox")).getByRole("option", { name: "Use the API key" })
    );

    await waitFor(() => expect(setDefault).toHaveBeenCalledWith("openai", account.id, "api_key"));
  });

  it("clears the caller's own default", async () => {
    defaultsResult = [openaiDefault("api_key")];
    render(<ProviderAccountsSettings />);

    fireEvent.click(screen.getAllByRole("combobox", { name: "Default account" })[0]);
    fireEvent.click(
      within(screen.getByRole("listbox")).getByRole("option", { name: "No default (API key)" })
    );

    await waitFor(() => expect(clearDefault).toHaveBeenCalledWith("openai"));
    expect(setDefault).not.toHaveBeenCalled();
    expect(toast.success).toHaveBeenCalledWith("Default cleared");
  });

  it("sets the provider default from the account row", async () => {
    render(<ProviderAccountsSettings />);

    openActions("Team ChatGPT");
    fireEvent.click(await screen.findByRole("menuitem", { name: "Make default" }));

    await waitFor(() => {
      expect(setDefault).toHaveBeenCalledWith("openai", account.id, "provider_account");
    });
  });

  it("locks every account mutation while an operation is in flight", async () => {
    let finishAction!: () => void;
    runAction.mockImplementation(
      () =>
        new Promise<void>((resolve) => {
          finishAction = resolve;
        })
    );
    accountsResult = [account, { ...account, id: "c".repeat(32), displayName: "Backup ChatGPT" }];
    defaultsResult = [openaiDefault("provider_account")];
    render(<ProviderAccountsSettings />);

    fireEvent.pointerDown(screen.getByRole("button", { name: "More actions for Team ChatGPT" }), {
      button: 0,
      ctrlKey: false,
    });
    fireEvent.click(await screen.findByRole("menuitem", { name: "Verify" }));

    expect(screen.getByRole("button", { name: "Connect" })).toBeDisabled();
    expect(screen.getAllByRole("combobox", { name: "Default account" })[0]).toBeDisabled();
    expect(screen.getByRole("button", { name: "More actions for Backup ChatGPT" })).toBeDisabled();
    expect(runAction).toHaveBeenCalledTimes(1);

    await act(async () => finishAction());
    await waitFor(() => expect(screen.getByRole("button", { name: "Connect" })).toBeEnabled());
  });

  it("lets a member connect and run every owner action on their own account", async () => {
    allowedPermissions = new Set(["provider_accounts.read", "provider_accounts.manage_own"]);
    render(<ProviderAccountsSettings />);

    expect(screen.getByRole("button", { name: "Connect" })).toBeEnabled();
    expect(screen.getByText("Owner: You")).toBeInTheDocument();
    expect(screen.getByText(/Connected subscriptions are personal/)).toBeInTheDocument();
    openActions("Team ChatGPT");
    for (const name of ["Reconnect", "Verify", "Make default", "Rename", "Disable", "Archive"]) {
      expect(await screen.findByRole("menuitem", { name })).toBeInTheDocument();
    }
  });

  it("shows an administrator other members' accounts as not usable, with lifecycle actions only", async () => {
    accountsResult = [account, colleagueAccount];
    render(<ProviderAccountsSettings />);

    const others = screen
      .getByRole("heading", { name: "Other members' accounts" })
      .closest("section")!;
    expect(within(others).getByText("Colleague ChatGPT")).toBeInTheDocument();
    expect(within(others).getAllByText(/Not usable by you/).length).toBeGreaterThan(0);
    expect(within(others).getByText("Owner: Colleague Name")).toBeInTheDocument();
    const yours = screen.getByRole("heading", { name: "Your accounts" }).closest("section")!;
    expect(within(yours).queryByText("Colleague ChatGPT")).not.toBeInTheDocument();

    openActions("Colleague ChatGPT");
    expect(await screen.findByRole("menuitem", { name: "Disable" })).toBeInTheDocument();
    expect(screen.getByRole("menuitem", { name: "Archive" })).toBeInTheDocument();
    for (const name of ["Reconnect", "Verify", "Make default", "Rename"]) {
      expect(screen.queryByRole("menuitem", { name })).not.toBeInTheDocument();
    }
    fireEvent.click(screen.getByRole("menuitem", { name: "Disable" }));
    fireEvent.click(await screen.findByRole("button", { name: "Disable" }));
    await waitFor(() => expect(runAction).toHaveBeenCalledWith(colleagueAccount.id, "disable"));
  });

  it("never offers another member's account as a default", () => {
    accountsResult = [account, colleagueAccount];
    render(<ProviderAccountsSettings />);

    fireEvent.click(screen.getAllByRole("combobox", { name: "Default account" })[0]);
    const listbox = within(screen.getByRole("listbox"));
    expect(listbox.getByRole("option", { name: "Team ChatGPT" })).toBeInTheDocument();
    expect(listbox.queryByRole("option", { name: "Colleague ChatGPT" })).not.toBeInTheDocument();
  });

  it("only archives an ownerless legacy account", () => {
    accountsResult = [
      { ...colleagueAccount, ownerUserId: null, createdBy: null, status: "disabled" },
    ];
    render(<ProviderAccountsSettings />);

    expect(screen.getByText("Owner: No owner")).toBeInTheDocument();
    expect(
      screen.getByText(
        "This account has no recorded owner. It stays disabled and can only be archived."
      )
    ).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Enable" })).not.toBeInTheDocument();
  });

  it("shows primary actions only for accounts needing intervention", async () => {
    render(<ProviderAccountsSettings />);

    expect(screen.queryByText(account.externalAccountId)).not.toBeInTheDocument();
    expect(screen.getByText("Verified Never")).toHaveClass("whitespace-nowrap");
    expect(screen.getByText("Used Never")).toHaveClass("whitespace-nowrap");
    expect(screen.queryByRole("button", { name: "Reconnect" })).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Disable" })).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Verify" })).not.toBeInTheDocument();
    expect(screen.queryByRole("menuitem", { name: "Rename" })).not.toBeInTheDocument();
    expect(screen.queryByRole("menuitem", { name: "Archive" })).not.toBeInTheDocument();

    fireEvent.pointerDown(screen.getByRole("button", { name: "More actions for Team ChatGPT" }), {
      button: 0,
      ctrlKey: false,
    });

    expect(await screen.findByRole("menuitem", { name: "Make default" })).toBeInTheDocument();
    expect(screen.getByRole("menuitem", { name: "Reconnect" })).toBeInTheDocument();
    expect(screen.getByRole("menuitem", { name: "Verify" })).toBeInTheDocument();
    expect(screen.getByRole("menuitem", { name: "Disable" })).toBeInTheDocument();
    expect(screen.getByRole("menuitem", { name: "Rename" })).toBeInTheDocument();
    expect(screen.getByRole("menuitem", { name: "Archive" })).toBeInTheDocument();
    fireEvent.click(screen.getByRole("menuitem", { name: "Copy account ID" }));
    await waitFor(() =>
      expect(navigator.clipboard.writeText).toHaveBeenCalledWith(account.externalAccountId)
    );
  });

  it("surfaces reconnect only as the primary action when an account needs attention", async () => {
    accountsResult = [{ ...account, status: "reconnect_required" }];
    render(<ProviderAccountsSettings />);

    expect(screen.getByRole("button", { name: "Reconnect" })).toBeInTheDocument();
    expect(
      screen.getByText("This account cannot start new sessions until its owner reconnects it.")
    ).toBeInTheDocument();
    fireEvent.pointerDown(screen.getByRole("button", { name: "More actions for Team ChatGPT" }), {
      button: 0,
      ctrlKey: false,
    });
    expect(await screen.findByRole("menuitem", { name: "Rename" })).toBeInTheDocument();
    expect(screen.queryByRole("menuitem", { name: "Reconnect" })).not.toBeInTheDocument();
  });

  it("surfaces enable as the primary action when an account is disabled", async () => {
    accountsResult = [{ ...account, status: "disabled" }];
    render(<ProviderAccountsSettings />);

    expect(screen.getByRole("button", { name: "Enable" })).toBeInTheDocument();
    expect(
      screen.getByText("This account is disabled and is not available for new sessions.")
    ).toBeInTheDocument();
    fireEvent.pointerDown(screen.getByRole("button", { name: "More actions for Team ChatGPT" }), {
      button: 0,
      ctrlKey: false,
    });
    expect(await screen.findByRole("menuitem", { name: "Reconnect" })).toBeInTheDocument();
  });

  it("confirms disable and runs the lifecycle action", async () => {
    render(<ProviderAccountsSettings />);
    fireEvent.pointerDown(screen.getByRole("button", { name: "More actions for Team ChatGPT" }), {
      button: 0,
      ctrlKey: false,
    });
    fireEvent.click(await screen.findByRole("menuitem", { name: "Disable" }));
    fireEvent.click(screen.getByRole("button", { name: "Disable" }));

    await waitFor(() => {
      expect(runAction).toHaveBeenCalledWith(account.id, "disable");
    });
  });

  it("renders exact legacy key locations returned by the backend", () => {
    legacyCredentialsResult = {
      loading: false,
      legacyKeys: [
        { scope: "global", key: "OPENAI_OAUTH_REFRESH_TOKEN" },
        {
          scope: "repository",
          scopeId: "7",
          repository: "acme/repo",
          key: "XAI_OAUTH_ACCESS_TOKEN",
        },
        { scope: "environment", scopeId: "env-1", key: "XAI_OAUTH_REFRESH_TOKEN" },
      ],
      refresh: vi.fn(),
    };

    render(<ProviderAccountsSettings />);

    expect(screen.getByText("Global: OPENAI_OAUTH_REFRESH_TOKEN")).toBeInTheDocument();
    expect(
      screen.getByText("Repository acme/repo (7): XAI_OAUTH_ACCESS_TOKEN")
    ).toBeInTheDocument();
    expect(screen.getByText("Environment env-1: XAI_OAUTH_REFRESH_TOKEN")).toBeInTheDocument();
  });

  it("reports when legacy credential inventory cannot be loaded", () => {
    legacyCredentialsResult = {
      loading: false,
      legacyKeys: [],
      error: new Error("inventory unavailable"),
    };

    render(<ProviderAccountsSettings />);

    expect(screen.getByRole("alert")).toHaveTextContent(
      "Failed to inspect legacy OAuth credentials."
    );
  });
});
