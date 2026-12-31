### Fixed

- Desktop: a long chat is summarized once, right before the next message, instead of twice when that message was sent quickly. A slow summary no longer hides the newest question and reply when the chat is opened again.
- Desktop: Stop now also works while a chat is being summarized. The message isn't sent, and the question stays in the chat. Quitting the app during a summary keeps the question too.
- Desktop: a long new message, and the images in a chat, now count when the app decides whether to summarize the chat first and how much of it to keep. A very long message is summarized too, instead of being kept and paid for again each time.
- Desktop: when the model refuses a chat as too long, also in the middle of a reply that uses tools, the chat is summarized and the reply goes on. Before, this happened in the background after the error was shown, and cost a reply nobody saw. If no summary would help, the chat says to choose a model with a larger context window.
- Desktop: when summarizing fails, the next message still includes the chat's last reply.
- Desktop: a message that fails at first, for example because the seller is overloaded, and is answered on the automatic retry now shows its reply. Before, it ended with the first error. Words from a try that broke off are gone once a later one answers.
- Desktop: the tokens a chat has used are now counted, also those of its summaries and of a try that failed. Before, the total was always 0. The list of chats and the search show them, and a cost only when it is known.
- Desktop: when a model can't read as much of a chat at once as a summary usually replaces, for example after a switch to a model with a smaller context window, the summary leaves more of the chat as it is. If that doesn't fit either, no summary is asked for.
- Desktop: when a seller answers a chat that is too long for it from only part of the chat, the chat is summarized and the reply is written again. If no summary helps, the reply stays.
- Desktop: deleting a chat now first stops what it is doing. Before, a message could still be sent, and the deleted chat could come back. Stop and Delete also work while a tool waits for approval.
