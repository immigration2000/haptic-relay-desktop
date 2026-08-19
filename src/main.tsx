// =============================================================================
// [렌더러 진입점] React 를 화면에 실제로 붙이는 단 하나의 파일
// =============================================================================
// index.html 의 <div id="root"></div> 를 찾아 그 안에 <App /> 을 그립니다.
//
// 이 파일이 없으면 App.tsx 는 "컴포넌트를 정의만 하고 아무도 안 부르는" 상태가 되어
// 창은 뜨는데 내용이 완전히 비어 보입니다. 실제로 그런 버그가 있었습니다.
// 자세한 내용은 docs/TROUBLESHOOTING.md 참고.
// =============================================================================

import { createRoot } from 'react-dom/client';
import App from './App';

const rootElement = document.getElementById('root');
if (!rootElement) throw new Error('root-element-not-found');

createRoot(rootElement).render(<App />);
