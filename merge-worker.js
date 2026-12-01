'use strict';

importScripts('image-merge.js');

self.onmessage = async ({ data: originals }) => {
  try { self.postMessage(await self.XCopyImageMerge.mergePng(originals)); }
  catch (error) { self.postMessage({ error: error.message }); }
};
