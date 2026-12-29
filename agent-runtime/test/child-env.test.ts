import { test } from 'node:test'
import assert from 'node:assert/strict'
import { childEnvironment } from '../src/child-env.js'

test('Pi and PTY only inherit desktop settings and explicit session options', () => {
  const env = childEnvironment({ CASSIA_SESSION_ID: 'test' }, {
    HOME:'/home/user', PATH:'/bin', DISPLAY:':1', OPENAI_API_KEY:'fake',
    RUNTIME_AUTH_TOKEN:'fake', ANTHROPIC_API_KEY:'fake', PRIVATE_KEY:'fake',
    CREDENTIALS_DIRECTORY:'/fake', CASSIA_SIGNING_KEY:'fake', CASSIA_RUNTIME_PUBLIC_KEY:'public',
  })
  assert.deepEqual(env, { HOME:'/home/user',PATH:'/bin',DISPLAY:':1',CASSIA_SESSION_ID:'test' })
})
