### Fixed

- Desktop: a long chat is summarized once, right before the next message, instead of twice when that message was sent quickly. A slow summary, or a slow chat title, no longer hides the newest question and reply when the chat is opened again.
- Desktop: Stop now also works while a chat is being summarized. The message isn't sent, and the question stays in the chat. Quitting the app during a summary keeps the question too.
- Desktop: deleting a chat now stops what it is still sending. Before, a message waiting for a summary was still sent and paid for, and the deleted chat's file came back.
- Desktop: a message refused as too long is no longer sent a second time in the background, which cost a reply nobody saw. The next message summarizes the chat first.
- Desktop: when summarizing fails, the next message still includes the chat's last reply.
