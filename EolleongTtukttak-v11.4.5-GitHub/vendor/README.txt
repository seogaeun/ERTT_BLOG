HEIC decoder setup

Run `npm install` and `npm run build:heic` from the mememate project root.
The build copies libheif-js/libheif/libheif.js to this folder as libheif.js.
When loaded by a script tag, globalThis.libheif is a factory function.
The extension invokes that factory and uses its initialized module's HeifDecoder.
