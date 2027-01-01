### Fixed

- Desktop: a long chat is summarized once, right before the next message, instead of twice when that message was sent quickly. A slow summary no longer hides the newest question and reply when the chat is opened again.
- Desktop: the new message and the images in a chat now count when the app decides whether to summarize the chat and how much of it to keep. The summary leaves room for a reply. When there is nothing to summarize and a full reply would not fit, the app asks for a shorter one.
- Desktop: when the model refuses a chat as too long, also in the middle of a reply that uses tools, the chat is summarized and the reply goes on. Before, this happened in the background after the error was shown. If neither a summary nor a shorter reply would help, the chat says to choose a model with a larger context window.
- Desktop: a summary that failed, was cut off, is blank or is too long for the chat to go on no longer changes the chat: the next message carries all of it, with its last reply.
- Desktop: a message that is answered on an automatic retry no longer ends with the error of the first try, and what that try had written no longer shows, neither in the reply, also in Telegram, nor when the chat is opened again. A retry that reaches the output limit before any words now says so.
- Desktop: Stop during an automatic retry ends the message as stopped, also while a tool waits for approval, and sends no further request.
- Desktop: a turn that ends normally without showing any words or completing a tool now reports an error instead of ending silently.
- Desktop: Stop now also works while a chat is being summarized, and so does quitting the app. During a summary before a message, the message isn't sent. During one after the model refused the chat as too long, the message isn't sent again. Either way, the question stays in the chat.
- Desktop: a chat whose Private messages were summarized is still kept out of Anonymous by default, also after it is opened again or for a message from Telegram. You can still choose to carry it into Anonymous.
