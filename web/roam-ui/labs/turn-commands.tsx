import { type FacetSelf, plugin, Translations } from "@earendil-works/pi-roam/v1";
import { ChatBubbleIcon, command, EditIcon, pageHold, useAction, useCommand, useHeld, useLinks } from "@earendil-works/pi-roam/v1/web";
import { CommandGroup, CommandItem, useCommandMenuInput, useCommandMenuQuery } from "@earendil-works/pi-roam/v1/web/commands";
import { useState } from "react";
import { turns } from "./turns.ts";

const labs = plugin("marrow.labs");
export const copy = labs.messages({ en: { group: "Labs", title: "Native Blood UI (Experimental)",
  retry: "Retry message in a new session…", edit: "Edit and resend in a new session…",
  fork: "Fork from message", regenerate: "Regenerate response", send: "Send edited message",
  choose: "Choose a message to fork", empty: "No matching messages",
} });
const retry = { id: labs.id("retry"), title: copy.message("retry"), icon: ChatBubbleIcon,
  searchTerms: [copy.message("regenerate"), copy.message("fork")] };
const edit = { id: labs.id("edit"), title: copy.message("edit"), icon: EditIcon };
const fields = ["prompts"] as const;

function Messages({ editing }: { editing: boolean }) {
  const hold = useHeld(turns, {}, fields);
  const held = hold.kind === "ready" ? hold.held : undefined;
  const action = useAction(held);
  const links = useLinks();
  const input = useCommandMenuInput();
  const query = useCommandMenuQuery();
  const [selected, select] = useState<number>();
  if (!held) return null;
  const { prompts } = held.data;
  async function send(row: typeof prompts[number], text: string) {
    if (!held) return;
    const answer = await action.run(ctx => held.plain.fork({ entry: row.entry, session: row.session, text }, ctx));
    if (answer.kind === "done") links.open({ kind: "workspace", workspace: answer.value });
  }
  const current = prompts.find(row => row.entry === selected);
  if (current) return <CommandGroup title={copy.message("send")}>
    <CommandItem icon={EditIcon} title={query} hint={current.name} disabled={!query.trim()} onPick={() => send(current, query)} />
  </CommandGroup>;
  const hits = prompts.filter(row => (row.name + " " + row.text).toLowerCase().includes(query.toLowerCase()));
  return <CommandGroup title={copy.message(hits.length ? "choose" : "empty")}>
    {hits.map(row => <CommandItem key={row.entry} title={row.text} hint={row.name}
      {...(editing ? { onContinue: () => { select(row.entry); input.setQuery(row.text); } }
        : { onPick: () => send(row, row.text) })} />)}
  </CommandGroup>;
}

export function turnCommands(self: FacetSelf) {
  self.contribute(Translations, copy.translations);
  command(self, retry);
  command(self, edit);
  pageHold(self, function TurnCommands() {
    useCommand(retry, () => ({ page: <Messages editing={false} /> }));
    useCommand(edit, () => ({ page: <Messages editing /> }));
    return null;
  });
}
