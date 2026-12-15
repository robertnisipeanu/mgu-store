'use strict';
/**
 * Colour scheme for kit-drawn screens (M Tricolour).
 */
const THEMES = {
    m_tricolour: {
        bg: '#060a10', panelTop: '#192332', panelBottom: '#101722', panelEdge: '#293547',
        track: '#1b212b', text: '#f4f7fb', dim: '#a4b4c9', accent: '#f4f7fb',
    },
};

function theme(id) { return THEMES[id] || THEMES.m_tricolour; }

module.exports = { THEMES, theme };
