# dev

Regression loop for overlay geometry. It runs the real vision prompt against one page image and
flags the failure mode where translation boxes come back as thin page-wide bands.

```
$env:TORII_KEY="sk-..."
node dev/loop.mjs dev/page.webp
```

Get `page.webp` by saving any page image from a reader. Nothing here ships in the extension.
The run writes `boxes.html` in the working directory; open it to see the returned boxes over the page.

Exit code 0 = GREEN. Red conditions: fewer than 3 regions, any box aspect over 8, or a box over
25% of the page area.
