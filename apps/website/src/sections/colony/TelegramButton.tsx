import type {JSX} from 'react';
import {Button} from '../../components';
import {TelegramIcon} from '../../parts/SocialLinks';
import {TELEGRAM_URL} from './config';

/** "Join the local AI Telegram group", with Telegram's mark in its blue: the same ghost button wherever the page offers the group.
 *  Nothing until config.ts has the group's link. */
export default function TelegramButton(): JSX.Element | null {
  if (!TELEGRAM_URL) return null;
  return <Button href={TELEGRAM_URL} variant="ghost" size="page" icon={<TelegramIcon size={16} brand />}>Join the local AI Telegram group</Button>;
}
