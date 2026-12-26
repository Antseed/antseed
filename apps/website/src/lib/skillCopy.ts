/** What the site offers to paste into an agent: a prompt with the setup skill's link, or the command that installs that skill. */
const SKILL = /antseed\.com\/skill\.md|skill install Antseed\/antseed join-buyer/i;

/** True when the copied text hands an agent the setup skill, wherever on the site it was copied. */
export const isSkillCopy = (text: string): boolean => SKILL.test(text);
