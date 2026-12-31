# Daifuda

Daifuda is the bookkeeping program on the office's PC. It is from 1998 and cannot be changed. It writes the price list and reads the orders of a day, both as CSV files:

- The text is Shift_JIS in the way Windows uses it, so names can hold `㈱`, `①`, or `髙`.
- Every field is in double quotes, and a double quote in a field is doubled. A field can hold commas, and a line break, which is a single LF. Lines end with CR LF, the last one too.
- The first line holds the names of the columns. The last line starts with `TOTAL` and says how many lines are between the two. A file without it, or with another number, was cut off on the way.

## Price list

```csv
"CODE","NAME","PRICE","SINCE","NOTE"
"00012001","奉書紙 ①","1,234.50","2026/04/01",""
"00012002","楮紙, 生成り","980","2026/06/01","㈱はしばみ ""特注""
2枚1組"
"TOTAL","2"
```

| Column  | Content                                                                                      |
| ------- | -------------------------------------------------------------------------------------------- |
| `CODE`  | Eight digits                                                                                 |
| `NAME`  | The article's name, never empty                                                              |
| `PRICE` | Yen for one sheet, in digits only, with up to two decimals, and commas between the thousands |
| `SINCE` | The day from which the price counts, as year, month, and day                                 |
| `NOTE`  | Empty for an article without a note                                                          |

People type these by hand, and Daifuda checks nothing that they type: a price can be `時価`, and a date a day that does not exist. An article that was edited on the day of the list can be in it twice; the later line is the current one.

[samples/PRICES.CSV](samples/PRICES.CSV) is a short list as Daifuda wrote it.

## Orders of a day

```csv
"ORDER","AT","SHOP","CODE","QTY","PRICE","AMOUNT"
"K-004711","2026/12/01 08:30","㈱はしばみ文具店","00012001","3","1,234.50","3,703"
"K-004712","2026/12/01 17:05","Caf? Tansu","00012002","20","980.00","19,600"
"TOTAL","2","23,303"
```

- The orders of the day, by order number. Days and times are Japan's.
- `QTY` has no commas. `PRICE` is the price of the order, which need not be the article's price of today, and always has two decimals. `AMOUNT` is the quantity times the price in whole yen, rounded down. The last line adds up the amounts.
- Daifuda refuses the whole file when it meets a character that it does not have. Write a `?` in its place, as in the second order, whose shop is called Café Tansu.
