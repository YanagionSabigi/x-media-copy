'use strict';

importScripts('image-merge.js');

self.onmessage = async ({ data: { originals, columns } }) => {
  try { self.postMessage(await self.XCopyImageMerge.mergePng(originals, undefined, columns)); }
  catch (error) { self.postMessage({ error: error.message }); }
};
