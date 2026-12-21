# GPT chat

Choose **GPT chat** under **Start with**, with the Claude profile whose setup it should use. It runs Claude Code with a GPT model behind it, so it has that profile's MCP servers, claude.ai connectors, skills, hooks and `CLAUDE.md`. Replies use your ChatGPT plan, not your Claude plan or an OpenAI API key.

**Codex chat** is different: it runs OpenAI's own Codex, with Codex's tools and Codex's MCP servers.

## Sign in

The first GPT chat shows a **sign in with ChatGPT** link. Open it on the machine running the Commando daemon, then allow Commando to use your ChatGPT plan. Every GPT chat on that machine shares the sign-in, which renews itself. It is kept in `~/.commando/chatgpt-plan` (readable only by you) and is separate from Codex's login.

## Usage and limits

- Requests go through OpenAI's [Sign in with ChatGPT for open-source and locally hosted apps](https://developers.openai.com/siwc/token-sharing-open-source), and count toward your plan's included usage.
- [ChatGPT's usage settings](https://chatgpt.com/settings/usage) show your plan's usage, Commando's own limit, and whether apps may spend credits (off unless you turn it on). At a limit, the chat says so and stops; nothing switches to API billing.

## Behavior

- The model menu offers GPT-6.3 Astra (the default), GPT-6.2 Sol and GPT-6 Luna. Where Claude Code asks for a Claude model, such as for a subagent, Opus becomes Astra, Sonnet becomes Sol and Haiku becomes Luna.
- The conversation compacts in time for a 272,000-token context window, the smallest of the three.
- Transcripts stay in the Claude profile. Saved conversations appear as **GPT** and reopen as GPT chats.
- Handing a chat between Claude and GPT keeps its Claude profile.
- Fast mode, changing profile mid-chat and the Claude Code terminal UI are not available.

## How it works

Each chat starts a small server on `127.0.0.1` (`server/agent-host/gpt/proxy.ts`) that translates between Anthropic's Messages API, which Claude Code speaks, and OpenAI's Responses API. The claude.ai connectors only load while Claude Code uses its Claude login, so Claude Code sends that login to the local server, which ignores it: it is never read, stored or passed on.

Anthropic doesn't support running Claude Code on other companies' models, so a Claude Code update can break this.

From an existing tmux pane, `commando-agent gpt --config-dir ~/.claude` starts the same chat.
