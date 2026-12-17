# AI팀

Claude, Gemini, ChatGPT를 한 화면에서 부르는 개인용 앱 (PWA). 폰과 PC에 각각 앱처럼 설치된다.

- 서버 없음: 각 AI 회사 API로 이 기기에서 바로 요청한다.
- API 키는 사용하는 기기의 저장소(localStorage)에만 저장되고, 이 저장소에는 들어 있지 않다.
- 모드: Claude 혼자 / 팀으로 나눠서 / Gemini / ChatGPT / 그림
- 프로젝트: 말한 내용으로 진행 중인 프로젝트를 골라 이어서 하고, 프로젝트 노트를 자동으로 고쳐 쓴다.
- 음성: 마이크로 말해서 입력, 답 읽어 주기.

`vendor/anthropic.mjs`는 `@anthropic-ai/sdk@1.22.0`을 esbuild로 묶은 파일이다.
