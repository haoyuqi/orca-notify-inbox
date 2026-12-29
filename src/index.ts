export const PLUGIN_METADATA = Object.freeze({
  id: 'notify-inbox',
  name: 'Orca Notify Inbox',
  version: '0.1.0',
});

export function getPluginMetadata(): Readonly<{
  id: string;
  name: string;
  version: string;
}> {
  return PLUGIN_METADATA;
}

export const intentionalTypeBreak: number = "broken";
