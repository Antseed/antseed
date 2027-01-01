### Fixed

- Desktop: a long chat is summarized once, right before the next message, instead of twice when that message was sent quickly. A slow summary no longer hides the newest question and reply when the chat is opened again.
- Desktop: Stop now also works while a chat is being summarized. The message isn't sent, and the question stays in the chat. Quitting the app during a summary keeps the question too.
- Desktop: a long new message, and the images in a chat, now count when the app decides whether to summarize the chat first and how much of it to keep. A very long message is summarized too, instead of being kept and paid for again each time.
- Desktop: when the model refuses a chat as too long, also in the middle of a reply that uses tools, the chat is summarized and the reply goes on. Before, this happened in the background after the error was shown, and cost a reply nobody saw. If no summary would help, the chat says to choose a model with a larger context window.
- Desktop: when summarizing fails, the next message still includes the chat's last reply. A summary that was cut off or is blank counts as failed too, and no longer replaces the chat.
- Desktop: a reply that stops because the chat fills the model's context window is written again after a summary, whichever API its seller speaks. Before, with some sellers it stayed cut off.
- Desktop: a message that fails at first, for example because the seller is overloaded, and is answered on the automatic retry now shows its reply. Before, it ended with the first error. Words from a try that broke off are gone once a later one answers.
- Desktop: the tokens shown for a chat, in the list of chats and the search, now include those of its summaries, of tries that failed and of replies that were replaced. A cost is shown only when all of these tokens have one.
- Desktop: a chat whose Private messages were summarized is still kept out of Anonymous, also after it is opened again or for a message from Telegram.
- Desktop: when a model can't read as much of a chat at once as a summary usually replaces, for example after a switch to a model with a smaller context window, the summary leaves more of the chat as it is. If that doesn't fit either, no summary is asked for.
- Desktop: when a seller answers a chat that is too long for it from only part of the chat, the chat is summarized and the reply is written again. If no summary helps, the reply stays.
- Desktop: deleting a chat now first stops what it is doing. Before, a message could still be sent, and the deleted chat could come back. Stop and Delete also work while a tool waits for approval or an image is downloaded, and nothing new can be sent in a chat while it is being deleted.
- CLI: when a seller of Anthropic Messages stops a reply because the context window is full, clients of the OpenAI APIs now see that too: as `native_finish_reason: "model_context_window_exceeded"`, next to the usual reason for a reply that was cut off.
