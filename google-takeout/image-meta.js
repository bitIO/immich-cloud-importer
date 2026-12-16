// Print an image's TIFF/EXIF/GPS metadata as JSON, using macOS ImageIO (JPEG, HEIC, PNG...).
//   osascript -l JavaScript image-meta.js /abs/path/photo.heic
ObjC.import("ImageIO");
ObjC.import("Foundation");
function run(argv) {
  const src = $.CGImageSourceCreateWithURL($.NSURL.fileURLWithPath(argv[0]), null);
  const props = src ? ObjC.castRefToObject($.CGImageSourceCopyPropertiesAtIndex(src, 0, null)) : $.NSDictionary.dictionary;
  const out = $.NSMutableDictionary.dictionary;
  for (const group of ["{TIFF}", "{Exif}", "{GPS}"]) {
    const sub = props.objectForKey(group);
    if (sub.isNil()) continue;
    const clean = $.NSMutableDictionary.dictionary;
    const keys = sub.allKeys;
    for (let i = 0; i < keys.count; i++) {
      const v = sub.objectForKey(keys.objectAtIndex(i));
      // binary blobs (e.g. Apple maker notes) can't be JSON: skip them
      if ($.NSJSONSerialization.isValidJSONObject($.NSArray.arrayWithObject(v))) clean.setObjectForKey(v, keys.objectAtIndex(i));
    }
    out.setObjectForKey(clean, group);
  }
  const data = $.NSJSONSerialization.dataWithJSONObjectOptionsError(out, 0, null);
  return $.NSString.alloc.initWithDataEncoding(data, $.NSUTF8StringEncoding).js;
}
