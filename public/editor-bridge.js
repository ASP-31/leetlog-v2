(function () {
  'use strict';

  function readCode() {
    try {
      var monaco = window.monaco;
      var editor = monaco && monaco.editor;
      var models = editor && typeof editor.getModels === 'function' ? editor.getModels() : [];
      if (!models || models.length === 0) return null;

      var candidates = [];
      for (var i = 0; i < models.length; i++) {
        var m = models[i];
        var langId = null;
        try {
          if (m && typeof m.getLanguageId === 'function') langId = m.getLanguageId();
        } catch (e) {
          langId = null;
        }
        if (m && langId && langId !== 'plaintext') candidates.push(m);
      }

      var model = candidates.length > 0 ? candidates[0] : models[0];
      if (!model || typeof model.getValue !== 'function') return null;

      var code = model.getValue();
      if (!code || !code.trim()) return null;

      var language = null;
      try {
        if (model && typeof model.getLanguageId === 'function') {
          var id = model.getLanguageId();
          if (id && id !== 'plaintext') language = id.toLowerCase();
        }
      } catch (e) {
        language = null;
      }

      return { code: code, language: language };
    } catch (e) {
      return null;
    }
  }

  window.addEventListener('message', function (event) {
    var data = event && event.data;
    if (!data || data.source !== 'leetlog' || data.type !== 'LEETLOG_GET_CODE' || !data.requestId) return;
    window.postMessage(
      {
        source: 'leetlog',
        type: 'LEETLOG_CODE',
        requestId: data.requestId,
        payload: readCode()
      },
      '*'
    );
  });
})();