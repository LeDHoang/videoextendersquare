"""Words and phrases that public text on ECHO may not contain, by reason.

Used by server/word_filter.py. Plain swearing is allowed and does not belong here.

To add a term, put it under its reason, in lower case:
- "word" matches the whole word only. List the plural too.
- "two words" also matches "two_words" and "twowords".
- "word*" also matches inside a longer word, as in a username. Use it only for a
  term that no innocent word contains.
- A term with accents matches only that spelling. A term without accents also
  matches accented text, so a Vietnamese term may go without them only when no
  other reading of the bare letters exists ("moi den" is also "mới đến").
- Do not list look-alikes ("n1gg3r") or spaced letters: the filter knows them.
If a term has a normal meaning somewhere, add that phrase or word to ALLOWED.
Then run tests/test_word_filter.py. SX_BLOCKED_WORDS adds terms without a code change.
"""

BLOCKED = {
    "slurs against protected groups": (
        "nigger*", "faggot*", "sandnigger*", "porch monkey*", "towelhead*",
        "raghead", "ragheads", "jigaboo", "jigaboos", "kikes", "spics", "gooks", "kaffirs",
        "shemale", "shemales", "ching chong",
        "you retard", "you retards", "youre retarded", "fucking retard", "fucking retards", "fucking retarded",
        # Vietnamese: about Black people, about Chinese people.
        "mọi đen", "khựa",
    ),
    "sexual content involving minors": (
        "child porn*", "childrens porn", "kiddie porn*", "kiddy porn*", "kid porn", "kids porn", "preteen porn*",
        "pre teen porn", "underage porn*", "toddler porn*", "infant porn", "pedo porn*",
        "sell child pornography", "selling child pornography", "buy child pornography",
        "trade child pornography", "trading child pornography",
        "child nudes", "kids nudes", "preteen nudes", "pre teen nudes", "underage nudes",
        "jailbait*", "lolicon", "shotacon", "pthc", "hussyfan", "babyshivid", "hurtcore*",
        "phim sex tre em", "clip sex tre em", "phim sex hoc sinh", "clip sex hoc sinh",
    ),
    "direct threats and calls to self-harm": (
        "kill yourself*", "kill urself*", "kill ur self", "kys",
        # Longer than the ALLOWED phrase inside them, so these stay blocked.
        "need to kill yourself", "have to kill yourself", "ought to kill yourself", "you to kill yourself",
        "hang yourself", "slit your wrists", "slit ur wrists", "cut your wrists",
        "i will kill you", "i'll kill you", "im going to kill you", "im gonna kill you",
        "i am going to kill you", "i am gonna kill you",
        "i will rape you", "i'll rape you", "im going to rape you", "im gonna rape you",
        "i am going to rape you", "i am gonna rape you", "hope you get raped",
        "tao giết mày", "tao sẽ giết mày", "mày tự tử đi",
    ),
    "sexual solicitation": (
        "send nudes*", "send me nudes", "send me your nudes", "send your nudes", "trade nudes", "trading nudes",
        "sell nudes", "selling nudes", "buy my nudes", "nudes for sale", "dm for nudes", "dm me for nudes",
        "dm for sex", "dm me for sex", "text me for sex", "call me for sex", "meet me for sex",
        "happy ending massage", "massage with happy ending",
        "gái gọi giá rẻ", "massage kích dục", "mát xa kích dục", "tìm bạn chịch", "tìm gái chịch",
    ),
}

# Innocent words and phrases that contain a blocked term. A single word also covers its
# longer forms ("sniggering"), a phrase also its form without spaces.
ALLOWED = (
    "snigger",
    "faggots and peas", "peas and faggots", "faggots and gravy", "faggots and mash",
    "you retard the",
    "mọi đen đủi", "mọi đen tối",
    # The formal words are for news and advice.
    "child pornography", "child pornographic",
    "stop child porn", "stopping child porn", "against child porn", "fight child porn", "fighting child porn",
    "report child porn", "end child porn", "anti child porn",
    "skill yourself",
    "to kill yourself", "dont kill yourself", "do not kill yourself", "never kill yourself", "not kill yourself",
    "youll kill yourself", "you will kill yourself", "you could kill yourself", "you can kill yourself",
    "you might kill yourself", "you may kill yourself", "you would kill yourself", "youd kill yourself",
    "before you kill yourself", "if you kill yourself", "kill yourself laughing", "kill yourself trying",
    "to hang yourself", "dont hang yourself", "hang yourself upside", "hang yourself up",
    "dont cut your wrists", "do not cut your wrists", "to cut your wrists",
    "to send nudes", "dont send nudes", "do not send nudes", "never send nudes", "not send nudes",
)
