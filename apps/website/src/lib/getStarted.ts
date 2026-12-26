/**
 * The phone's way in: the flow that creates a Telegram bot now and pastes its token into Antseed Desktop later. `label` is on every
 * way into it (the download button on a phone, the hero's phone face, the nav); `shareTitle` is what the share sheet shows for it.
 */
export const GET_STARTED = {href: '/get-started/', label: 'Get Antseed Desktop →', shareTitle: 'Get started with Antseed'} as const;

/** Where new people start: the setup skill on /agents/, with the line to paste into an agent. The nav, the phone menu and the
 *  download buttons on a phone lead here; /get-started/ (the Telegram flow) stays reachable from the hero's phone line. */
export const START_WITH_SKILL = {href: '/agents/', label: 'Set up with your agent →'} as const;
