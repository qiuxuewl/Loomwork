import { render } from 'solid-js/web'
import './styles/tokens.css'
import './styles/base.css'
import './styles/icons.css'
import './styles/app.css'
import { App } from './App.tsx'
import { installCaret } from './lib/input/caret.ts'
import { installStrandedPressFix } from './lib/input/stranded-press.ts'
import { initTheme, initUiZoom, installShellDrop, uiZoom } from './lib/store/index.ts'

// 先应用主题再 render：顺序相反时，若系统为浅色而用户选择深色，首帧会以浅色闪现。
initTheme()
installCaret()
// 顶栏的拖动区以 `start_dragging` 移动窗口，移动之后的第一次按下需要补发，见 stranded-press.ts。
installStrandedPressFix(window)
installShellDrop(window, uiZoom)

const root = document.getElementById('root')
if (!root) throw new Error('#root 缺失')

// 外壳设置好界面缩放之后再 render，理由同主题：先渲染时首帧以 100% 显示，随后整页跳变为保存的比例。
void initUiZoom().then(() => render(() => <App />, root))
