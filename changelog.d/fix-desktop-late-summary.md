### Fixed

- Desktop: a long chat is summarized once, right before the next message, instead of twice when that message was sent quickly. A slow summary no longer hides the newest question and reply when the chat is opened again.
- Desktop: the new message and the images in a chat now count when the app decides whether to summarize the chat and how much of it to keep. The summary leaves room for a reply.
- Desktop: when the model refuses a chat as too long, also in the middle of a reply that uses tools, the chat is summarized and the reply goes on. Before, this happened in the background after the error was shown. If no summary would help, the chat says to choose a model with a larger context window.
- Desktop: a summary that failed, was cut off, is blank or is too long for the chat to go on no longer changes the chat: the next message carries all of it, with its last reply.
- Desktop: a message that is answered on an automatic retry no longer ends with the error of the first try.
- Desktop: Stop during an automatic retry ends the message as stopped, also while a tool waits for approval, and sends no further request.
- Desktop: a reply with neither words nor tool calls is shown as an error instead of ending without a word, also after tools that all failed.
- Desktop: Stop now also works while a chat is being summarized. The message isn't sent, and the question stays in the chat, also when the app quits.
- Desktop: a chat whose Private messages were summarized is still kept out of Anonymous, also after it is opened again or for a message from Telegram.
