import { createContext, useContext, useState } from "react";
import { useTranslation } from "react-i18next";

import { ChevronDown } from "@/icons";
import { Button } from "@/components/ui/button";
import {
  DropdownMenu, DropdownMenuContent, DropdownMenuRadioGroup, DropdownMenuRadioItem, DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { webuiPath } from "@/lib/webui-path";
import { botsConfig } from "@/lib/bots";
import { cn } from "@/lib/utils";
import type { ShellRoute } from "@/shell-route";
import type { BotConfig } from "../../bot-config";

export const BotSelectionContext = createContext<{
  bot: BotConfig;
  select: (id: string) => void;
  rememberRoute: (route: ShellRoute) => void;
} | null>(null);

export function BotSwitcher({ compact = false, className, portalContainer }: {
  compact?: boolean;
  className?: string;
  portalContainer?: HTMLElement | null;
}) {
  const selection = useContext(BotSelectionContext);
  const { t } = useTranslation();
  if (!selection || !botsConfig) return null;
  const { bot, select } = selection;
  const label = t("sidebar.selectBot", { name: bot.name });
  return (
    <DropdownMenu modal={false}>
      <DropdownMenuTrigger asChild>
        <Button type="button" variant="ghost" aria-label={label} title={label}
          className={cn("host-no-drag h-8 min-w-0 gap-1.5 px-2 text-sidebar-content",
            compact && "w-11 flex-col gap-0 px-0.5 text-[10px]", className)}>
          <span className="min-w-0 max-w-full truncate">{bot.name}</span>
          <ChevronDown aria-hidden className="h-3.5 w-3.5 shrink-0 opacity-70" />
        </Button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="start" portalContainer={portalContainer}>
        <DropdownMenuRadioGroup value={bot.id} onValueChange={select}>
          {botsConfig.bots.map((option) => <DropdownMenuRadioItem key={option.id} value={option.id}>
            {option.name}
          </DropdownMenuRadioItem>)}
        </DropdownMenuRadioGroup>
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

export function BotMark({ className }: { className?: string }) {
  const bot = useContext(BotSelectionContext)?.bot;
  return <BotMarkImage key={bot?.id} iconUrl={bot?.iconUrl} className={className} />;
}

function BotMarkImage({ iconUrl, className }: { iconUrl?: string; className?: string }) {
  const [loaded, setLoaded] = useState(false);
  const size = cn("h-8 w-8 select-none object-contain", className);
  return <span className="relative inline-flex shrink-0" data-bot-mark>
    <img src={webuiPath("/brand/nanobot_mark.svg")} alt="" draggable={false} hidden={loaded} className={size} />
    {iconUrl && <img src={iconUrl} alt="" draggable={false} referrerPolicy="no-referrer"
      className={cn(size, "rounded-md", !loaded && "invisible absolute inset-0")}
      onLoad={() => setLoaded(true)} onError={() => setLoaded(false)} />}
  </span>;
}
