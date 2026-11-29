'use strict';
/**
 * Colour scheme for kit-drawn screens (M Tricolour).
 */
const THEMES = {
    m_tricolour: {
        bg: '#04060a', panelTop: '#141a24', panelBottom: '#0a0d13', panelEdge: '#242c39',
        track: '#1b212b', text: '#f4f7fb', dim: '#8a95a6', accent: '#f4f7fb',
    },
};

function theme(id) { return THEMES[id] || THEMES.m_tricolour; }

module.exports = { THEMES, theme };
