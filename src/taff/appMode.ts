import { createLocalSwitch } from "../lib/localSwitch";

/** On: the window shows Claake Taff. Off (default): Claake Code. */
const taff = createLocalSwitch("claake.taff", false);

export const setTaffMode = taff.set;
export const useTaffMode = taff.useSwitch;
