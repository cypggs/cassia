// highlight.js 11.11.1 (BSD-3-Clause). No automatic language detection.
import hljs from 'highlight.js/lib/common'
import dart from 'highlight.js/lib/languages/dart'
hljs.registerLanguage('dart',dart)
import scala from 'highlight.js/lib/languages/scala'
hljs.registerLanguage('scala',scala)
import powershell from 'highlight.js/lib/languages/powershell'
hljs.registerLanguage('powershell',powershell)
import protobuf from 'highlight.js/lib/languages/protobuf'
hljs.registerLanguage('protobuf',protobuf)
import dockerfile from 'highlight.js/lib/languages/dockerfile'
hljs.registerLanguage('dockerfile',dockerfile)
import gradle from 'highlight.js/lib/languages/gradle'
hljs.registerLanguage('gradle',gradle)
import latex from 'highlight.js/lib/languages/latex'
hljs.registerLanguage('latex',latex)
self.onmessage=({data:{id,lang,text}})=>{
  let html=''
  try{if(hljs.getLanguage(lang))html=hljs.highlight(text,{language:lang,ignoreIllegals:true}).value}catch{}
  self.postMessage({id,html})
}
