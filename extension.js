// 小陈工具箱:几个互不相干的功能,各在 src/ 下一个文件。
const wordcount = require('./src/wordcount');
const review = require('./src/review');
const reviewDesk = require('./src/reviewDesk');
const aiReply = require('./src/aiReply');
const tidyTabs = require('./src/tidyTabs');
const mdInlinePatch = require('./src/mdInlinePatch');

exports.activate = (context) => {
  wordcount.activate(context);
  review.activate(context);
  reviewDesk.activate(context);
  aiReply.activate(context);
  tidyTabs.activate(context);
  mdInlinePatch.activate(context);
};

exports.deactivate = () => review.deactivate();
