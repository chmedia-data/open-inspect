// @vitest-environment jsdom
/// <reference types="@testing-library/jest-dom" />

import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import * as matchers from "@testing-library/jest-dom/matchers";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ProviderAuthControls } from "./provider-auth-controls";

expect.extend(matchers);
afterEach(cleanup);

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

describe("ProviderAuthControls menu", () => {
  it("moves provider choices into a compact menu", async () => {
    const onChange = vi.fn();
    render(
      <ProviderAuthControls
        variant="menu"
        provider="openai"
        accounts={[account]}
        value={{ mode: "provider_account", accountId: account.id }}
        onChange={onChange}
      />
    );

    const trigger = screen.getByRole("button", {
      name: "OpenAI authentication options, Team ChatGPT",
    });
    expect(trigger).toHaveAttribute("title", "OpenAI authentication");
    expect(screen.getByTitle("OpenAI")).toBeInTheDocument();
    fireEvent.pointerDown(trigger, { button: 0, ctrlKey: false });

    expect(await screen.findByText("Session options")).toBeInTheDocument();
    const authenticationMenu = screen.getByRole("menuitem", { name: "OpenAI authentication" });
    authenticationMenu.focus();
    fireEvent.keyDown(authenticationMenu, { key: "ArrowRight" });

    expect(await screen.findByRole("menuitemradio", { name: "Team ChatGPT" })).toHaveAttribute(
      "aria-checked",
      "true"
    );
    expect(screen.queryByText(/acct_public/)).not.toBeInTheDocument();
    expect(screen.getByRole("menuitemradio", { name: "Your default" })).toBeInTheDocument();

    fireEvent.click(screen.getByRole("menuitemradio", { name: "No account" }));
    await waitFor(() => expect(onChange).toHaveBeenCalledWith({ mode: "api_key" }));
  });

  it("uses the Grok logo for xAI authentication", () => {
    render(
      <ProviderAuthControls
        variant="menu"
        provider="xai"
        accounts={[{ ...account, provider: "xai", displayName: "SuperGrok" }]}
        value={{ mode: "provider_account", accountId: account.id }}
        onChange={vi.fn()}
      />
    );

    expect(
      screen.getByRole("button", {
        name: "xAI authentication options, SuperGrok",
      })
    ).toBeInTheDocument();
    expect(screen.getByTitle("Grok")).toBeInTheDocument();
  });

  it("keeps the effective default in the compact trigger's accessible label", () => {
    render(
      <ProviderAuthControls
        variant="menu"
        provider="openai"
        accounts={[account]}
        defaultValue={{
          provider: "openai",
          providerAccountId: account.id,
          unattendedMode: "provider_account",
          createdAt: 1,
          updatedAt: 1,
        }}
        onChange={vi.fn()}
      />
    );

    expect(
      screen.getByRole("button", {
        name: "OpenAI authentication options, Team ChatGPT",
      })
    ).toBeInTheDocument();
    expect(screen.getByTitle("OpenAI")).toBeInTheDocument();
  });

  it("identifies an unavailable default account in the compact trigger's accessible label", () => {
    render(
      <ProviderAuthControls
        variant="menu"
        provider="openai"
        accounts={[{ ...account, status: "reconnect_required" }]}
        defaultValue={{
          provider: "openai",
          providerAccountId: account.id,
          unattendedMode: "provider_account",
          createdAt: 1,
          updatedAt: 1,
        }}
        onChange={vi.fn()}
      />
    );

    expect(
      screen.getByRole("button", {
        name: "OpenAI authentication options, Unavailable account",
      })
    ).toBeInTheDocument();
    expect(screen.getByTitle("OpenAI")).toBeInTheDocument();
  });

  it("ignores the caller's default when unpinned means the API key", () => {
    render(
      <ProviderAuthControls
        provider="openai"
        accounts={[account]}
        defaultValue={{
          provider: "openai",
          providerAccountId: account.id,
          unattendedMode: "provider_account",
          createdAt: 1,
          updatedAt: 1,
        }}
        policyLabel="Not pinned: API key"
        unpinnedUsesApiKey
        onChange={vi.fn()}
      />
    );

    expect(screen.getByRole("combobox")).toHaveTextContent("Not pinned: API key");
    expect(screen.queryByText(/Team ChatGPT/)).toBeNull();
  });

  it("offers only the caller's own active accounts", async () => {
    const othersAccount = {
      ...account,
      id: "c".repeat(32),
      displayName: "Colleague ChatGPT",
      ownerUserId: "user-2",
      usable: false,
    };
    const disabledAccount = {
      ...account,
      id: "d".repeat(32),
      displayName: "Old ChatGPT",
      status: "disabled" as const,
    };
    render(
      <ProviderAuthControls
        variant="menu"
        provider="openai"
        accounts={[account, othersAccount, disabledAccount]}
        onChange={vi.fn()}
      />
    );

    fireEvent.pointerDown(
      screen.getByRole("button", { name: "OpenAI authentication options, Your default" }),
      { button: 0, ctrlKey: false }
    );
    const authenticationMenu = await screen.findByRole("menuitem", {
      name: "OpenAI authentication",
    });
    authenticationMenu.focus();
    fireEvent.keyDown(authenticationMenu, { key: "ArrowRight" });

    expect(await screen.findByRole("menuitemradio", { name: "Team ChatGPT" })).toBeInTheDocument();
    expect(screen.queryByRole("menuitemradio", { name: "Colleague ChatGPT" })).toBeNull();
    expect(screen.queryByRole("menuitemradio", { name: "Old ChatGPT" })).toBeNull();
  });

  it("names someone else's account as unavailable even if it is the selected value", () => {
    render(
      <ProviderAuthControls
        provider="openai"
        accounts={[{ ...account, ownerUserId: "user-2", usable: false }]}
        value={{ mode: "provider_account", accountId: account.id }}
        onChange={vi.fn()}
      />
    );

    expect(screen.getByRole("combobox")).toHaveTextContent("Unavailable account");
  });

  it("labels an unavailable account in the standard selector", () => {
    render(
      <ProviderAuthControls
        provider="openai"
        accounts={[]}
        value={{ mode: "provider_account", accountId: account.id }}
        onChange={vi.fn()}
      />
    );

    expect(screen.getByRole("combobox")).toHaveTextContent("Unavailable account");
  });

  it("disables both control variants while the owning form is locked", () => {
    const { rerender } = render(
      <ProviderAuthControls
        variant="menu"
        provider="openai"
        accounts={[account]}
        disabled
        onChange={vi.fn()}
      />
    );
    expect(
      screen.getByRole("button", { name: "OpenAI authentication options, Your default" })
    ).toBeDisabled();

    rerender(
      <ProviderAuthControls provider="openai" accounts={[account]} disabled onChange={vi.fn()} />
    );
    expect(screen.getByRole("combobox")).toBeDisabled();
  });

  it("blocks an already-open menu when the owning form becomes locked", async () => {
    const onChange = vi.fn();
    const { rerender } = render(
      <ProviderAuthControls
        variant="menu"
        provider="openai"
        accounts={[account]}
        onChange={onChange}
      />
    );
    const trigger = screen.getByRole("button", {
      name: "OpenAI authentication options, Your default",
    });
    fireEvent.pointerDown(trigger, { button: 0, ctrlKey: false });
    const authenticationMenu = await screen.findByRole("menuitem", {
      name: "OpenAI authentication",
    });
    authenticationMenu.focus();
    fireEvent.keyDown(authenticationMenu, { key: "ArrowRight" });
    const noAccount = await screen.findByRole("menuitemradio", { name: "No account" });

    rerender(
      <ProviderAuthControls
        variant="menu"
        provider="openai"
        accounts={[account]}
        disabled
        onChange={onChange}
      />
    );

    expect(noAccount).toHaveAttribute("aria-disabled", "true");
    fireEvent.click(noAccount);
    expect(onChange).not.toHaveBeenCalled();
  });
});

describe("ProviderAuthControls harness capabilities", () => {
  const anthropicAccount = {
    ...account,
    id: "b".repeat(32),
    provider: "anthropic" as const,
    displayName: "Owner Claude",
  };

  it("offers no accounts for a provider the harness runs on its API key alone", () => {
    render(
      <ProviderAuthControls
        provider="anthropic"
        harness="opencode"
        accounts={[anthropicAccount]}
        defaultValue={{
          provider: "anthropic",
          providerAccountId: anthropicAccount.id,
          unattendedMode: "provider_account",
          createdAt: 1,
          updatedAt: 1,
        }}
        onChange={vi.fn()}
      />
    );

    expect(screen.getByRole("combobox")).toHaveTextContent("Your default: No account");
    expect(
      screen.getByText(
        "OpenCode runs Anthropic on its API key; connected accounts are not offered."
      )
    ).toBeInTheDocument();
  });

  it("keeps the account choices where the harness can select them", () => {
    render(
      <ProviderAuthControls
        provider="anthropic"
        harness="claude"
        accounts={[anthropicAccount]}
        value={{ mode: "provider_account", accountId: anthropicAccount.id }}
        onChange={vi.fn()}
      />
    );

    expect(screen.getByRole("combobox")).toHaveTextContent("Owner Claude");
  });
});
