export const GENERATE_HELP =
  "Create a new file in project storage. Supply markdown (txt/md/docx/pdf/pptx, slides separated by ---), spec ({rows:[[...]]} for csv/xlsx, {slides:[{title,body}]} for pptx, {svg} for svg/png, {text} for text/docx/pdf, any JSON for json), or files [{name,base64}] for zip. Office template: default.";
export const generateName = (name: unknown, format: string): name is string =>
  typeof name === "string" &&
  /^[\p{L}\p{N}_][\p{L}\p{N}_. -]{0,149}$/u.test(name) &&
  new TextEncoder().encode(name).length <= 200 &&
  name.endsWith("." + format);
