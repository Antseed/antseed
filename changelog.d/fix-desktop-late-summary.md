### Fixed

- Desktop: a long chat is summarized once, right before the next message, instead of twice when that message was sent quickly. A slow summary, or a slow chat title, no longer hides the newest question and reply when the chat is opened again.
- Desktop: Stop now also works while a chat is being summarized. The message isn't sent, and the question stays in the chat. Quitting the app during a summary keeps the question too.
- Desktop: Stop and a new message now also work while the chat waits for you to allow a tool. No tool of that reply runs any more.
- Desktop: deleting a chat now stops what it is still sending. Before, a message waiting for a summary was still sent and paid for, and the deleted chat's file came back.
- Desktop: a long new message, and the images in a chat, now count when the app decides whether to summarize the chat first and how much of it to keep. Before, the model could refuse the message as too long.
- Desktop: when the model refuses a chat as too long, also in the middle of a reply that uses tools, the chat is summarized and the reply goes on. Before, this happened in the background after the error was shown, and cost a reply nobody saw.
- Desktop: when summarizing fails, the next message still includes the chat's last reply.
- Desktop: a long chat goes on after you switch to a model with a smaller context window: the model that gave the last reply summarizes it first, or the new one when that model can't. Before, the new model could refuse every message until you switched back.
- Desktop: a very long message no longer makes a chat fail on a model with a small context window, with a new summary paid for each time: the summary covers that message too. When the model refused the chat and no summary would help, the chat says to choose a model with a larger context window.
- Desktop: a new message sent while an earlier one is still being prepared no longer has its tool request denied by itself.
