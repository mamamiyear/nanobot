import { webuiPath } from "@/lib/webui-path";

export function WebSocketIcon() {
  return (
    <img src={webuiPath("brand/nanobot_mark.svg")} alt="" className="h-6 w-6 object-contain" draggable={false} />
  );
}
