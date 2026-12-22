import { createLocalSwitch } from "./localSwitch";

/** Settings > Tools > Game layer: grade badge after a verified turn and grade distribution in the usage page. On by default. */
const gameLayer = createLocalSwitch("claake.gameLayer", true);

export const readGameLayer = gameLayer.read;
export const setGameLayer = gameLayer.set;
export const useGameLayer = gameLayer.useSwitch;
